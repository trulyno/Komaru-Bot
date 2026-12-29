import { EmbedBuilder } from 'discord.js';
import { hasBotAdminAccess } from '../commandHandlers';
import { commandRegistry } from '../commandRegistry';
import { config } from '../config';
import { BotModule, moduleLoader } from '../moduleLoader';
import { UNBLOCKABLE_MODULES } from '../services/moduleConfigService';

function checkAdmin(interaction: any): boolean {
    return hasBotAdminAccess({
        userId: interaction.user?.id,
        member: interaction.member,
        memberPermissions: interaction.memberPermissions,
    });
}

const moduleDefinition: BotModule = {
    name: 'admin',
    description: 'Admin commands for bot control, module configuration, and command syncing',
    help: {
        summary: 'Server administration and bot management utilities',
        description:
            'Allows Discord administrators to enable/disable modules per guild and per channel, sync slash commands, and control the bot runtime.',
        usage: '/module_enable <module> | /module_disable <module> | /module_channel_disable <module> [channel] | !synccommands | !cleancommands | !restartbot | !stopbot',
        commands: [
            {
                name: 'module_list',
                description: 'List all loaded bot modules with descriptions',
                usage: '/module_list',
            },
            {
                name: 'module_status',
                description: 'Check enabled and disabled modules in this guild and channel',
                usage: '/module_status [channel:channel]',
            },
            {
                name: 'module_enable',
                description: 'Enable a module server-wide for this guild',
                usage: '/module_enable <module:name>',
            },
            {
                name: 'module_disable',
                description: 'Disable a module server-wide for this guild',
                usage: '/module_disable <module:name>',
            },
            {
                name: 'module_channel_disable',
                description: 'Disable a module in a specific channel',
                usage: '/module_channel_disable <module:name> [channel:channel]',
            },
            {
                name: 'module_channel_enable',
                description: 'Re-enable a module in a specific channel',
                usage: '/module_channel_enable <module:name> [channel:channel]',
            },
        ],
        examples: [
            '/module_status',
            '/module_disable module:chess',
            '/module_enable module:chess',
            '/module_channel_disable module:calculator channel:#general',
            '/module_channel_enable module:calculator channel:#general',
        ],
    },
    register: async () => {
        // Bot lifecycle (sync/clean commands, restart, stop) is handled by the `!synccommands`,
        // `!cleancommands`, `!restartbot` and `!stopbot` text commands in src/index.ts. They keep
        // working even when the slash command sync itself fails.

        // Module Management Commands
        commandRegistry.register({
            name: 'module_list',
            description: 'List all loaded bot modules',
            handler: async (interaction: any) => {
                const modules = moduleLoader
                    .getAllModules()
                    .sort((a, b) => a.name.localeCompare(b.name));
                const list = modules.map((m) => `• **\`${m.name}\`**: ${m.description}`).join('\n');

                const embed = new EmbedBuilder()
                    .setTitle('Bot Modules')
                    .setDescription(list || 'No modules loaded.')
                    .setColor(0x6a5acd);

                await interaction.reply({ embeds: [embed], ephemeral: true });
            },
        });

        commandRegistry.register({
            name: 'module_status',
            description: 'Show enabled and disabled modules in this guild and channel',
            options: [
                {
                    name: 'channel',
                    description: 'Channel to check (defaults to current channel)',
                    type: 7, // CHANNEL
                    required: false,
                },
            ],
            handler: async (interaction: any) => {
                const guildId = interaction.guildId;
                if (!guildId) {
                    await interaction.reply({
                        content: 'This command can only be used in a server.',
                        ephemeral: true,
                    });
                    return;
                }

                const targetChannel = interaction.options?.getChannel?.('channel');
                const channelId = targetChannel?.id || interaction.channelId;
                const channelName = targetChannel?.name
                    ? `#${targetChannel.name}`
                    : `<#${channelId}>`;

                const modules = moduleLoader
                    .getAllModules()
                    .sort((a, b) => a.name.localeCompare(b.name));

                const lines = modules.map((mod) => {
                    const isGuildEnabled = config.modules.isModuleEnabled(mod.name, guildId);
                    const isChannelEnabled = config.modules.isModuleEnabled(
                        mod.name,
                        guildId,
                        channelId,
                    );

                    let status = '🟢 Enabled';
                    if (!isGuildEnabled) {
                        status = '🔴 Disabled (Server-wide)';
                    } else if (!isChannelEnabled) {
                        status = `🟡 Disabled in ${channelName}`;
                    }

                    return `• **${mod.name}**: ${status}`;
                });

                const embed = new EmbedBuilder()
                    .setTitle('Module Status Overview')
                    .setDescription(
                        `**Server ID**: \`${guildId}\`\n**Channel**: ${channelName}\n\n${lines.join('\n')}`,
                    )
                    .setColor(0x6a5acd);

                await interaction.reply({ embeds: [embed], ephemeral: true });
            },
        });

        commandRegistry.register({
            name: 'module_enable',
            description: 'Enable a module server-wide for this guild',
            options: [
                {
                    name: 'module',
                    description: 'The name of the module to enable',
                    type: 3, // STRING
                    required: true,
                },
            ],
            handler: async (interaction: any) => {
                if (!checkAdmin(interaction)) {
                    await interaction.reply({
                        content: 'You do not have permission to configure modules.',
                        ephemeral: true,
                    });
                    return;
                }

                const guildId = interaction.guildId;
                if (!guildId) {
                    await interaction.reply({
                        content: 'This command can only be used in a server.',
                        ephemeral: true,
                    });
                    return;
                }

                const moduleName = interaction.options.getString('module')?.trim();
                const targetMod = moduleLoader.getModule(moduleName);
                if (!targetMod) {
                    await interaction.reply({
                        content: `Module \`${moduleName}\` does not exist. Use \`/module_list\` to see available modules.`,
                        ephemeral: true,
                    });
                    return;
                }

                const changed = config.modules.enableModuleInGuild(guildId, targetMod.name);
                if (changed) {
                    await interaction.reply({
                        content: `✅ Module \`${targetMod.name}\` has been **enabled** server-wide.`,
                        ephemeral: true,
                    });
                } else {
                    await interaction.reply({
                        content: `ℹ️ Module \`${targetMod.name}\` is already enabled server-wide.`,
                        ephemeral: true,
                    });
                }
            },
        });

        commandRegistry.register({
            name: 'module_disable',
            description: 'Disable a module server-wide for this guild',
            options: [
                {
                    name: 'module',
                    description: 'The name of the module to disable',
                    type: 3, // STRING
                    required: true,
                },
            ],
            handler: async (interaction: any) => {
                if (!checkAdmin(interaction)) {
                    await interaction.reply({
                        content: 'You do not have permission to configure modules.',
                        ephemeral: true,
                    });
                    return;
                }

                const guildId = interaction.guildId;
                if (!guildId) {
                    await interaction.reply({
                        content: 'This command can only be used in a server.',
                        ephemeral: true,
                    });
                    return;
                }

                const moduleName = interaction.options.getString('module')?.trim();
                const targetMod = moduleLoader.getModule(moduleName);
                if (!targetMod) {
                    await interaction.reply({
                        content: `Module \`${moduleName}\` does not exist. Use \`/module_list\` to see available modules.`,
                        ephemeral: true,
                    });
                    return;
                }

                if (UNBLOCKABLE_MODULES.has(targetMod.name.toLowerCase())) {
                    await interaction.reply({
                        content: `⚠️ The \`${targetMod.name}\` module is a core system module and cannot be disabled.`,
                        ephemeral: true,
                    });
                    return;
                }

                const changed = config.modules.disableModuleInGuild(guildId, targetMod.name);
                if (changed) {
                    await interaction.reply({
                        content: `🛑 Module \`${targetMod.name}\` has been **disabled** server-wide.`,
                        ephemeral: true,
                    });
                } else {
                    await interaction.reply({
                        content: `ℹ️ Module \`${targetMod.name}\` is already disabled server-wide.`,
                        ephemeral: true,
                    });
                }
            },
        });

        commandRegistry.register({
            name: 'module_channel_disable',
            description: 'Disable a module in a specific channel',
            options: [
                {
                    name: 'module',
                    description: 'The name of the module to disable in channel',
                    type: 3, // STRING
                    required: true,
                },
                {
                    name: 'channel',
                    description: 'Channel to disable module in (defaults to current channel)',
                    type: 7, // CHANNEL
                    required: false,
                },
            ],
            handler: async (interaction: any) => {
                if (!checkAdmin(interaction)) {
                    await interaction.reply({
                        content: 'You do not have permission to configure modules.',
                        ephemeral: true,
                    });
                    return;
                }

                const guildId = interaction.guildId;
                if (!guildId) {
                    await interaction.reply({
                        content: 'This command can only be used in a server.',
                        ephemeral: true,
                    });
                    return;
                }

                const moduleName = interaction.options.getString('module')?.trim();
                const targetMod = moduleLoader.getModule(moduleName);
                if (!targetMod) {
                    await interaction.reply({
                        content: `Module \`${moduleName}\` does not exist. Use \`/module_list\` to see available modules.`,
                        ephemeral: true,
                    });
                    return;
                }

                if (UNBLOCKABLE_MODULES.has(targetMod.name.toLowerCase())) {
                    await interaction.reply({
                        content: `⚠️ The \`${targetMod.name}\` module is a core system module and cannot be disabled.`,
                        ephemeral: true,
                    });
                    return;
                }

                const targetChannel = interaction.options?.getChannel?.('channel');
                const channelId = targetChannel?.id || interaction.channelId;
                const channelName = targetChannel?.name
                    ? `#${targetChannel.name}`
                    : `<#${channelId}>`;

                const changed = config.modules.disableModuleInChannel(
                    guildId,
                    channelId,
                    targetMod.name,
                );

                if (changed) {
                    await interaction.reply({
                        content: `🛑 Module \`${targetMod.name}\` has been **disabled** in channel ${channelName}.`,
                        ephemeral: true,
                    });
                } else {
                    await interaction.reply({
                        content: `ℹ️ Module \`${targetMod.name}\` is already disabled in channel ${channelName}.`,
                        ephemeral: true,
                    });
                }
            },
        });

        commandRegistry.register({
            name: 'module_channel_enable',
            description: 'Re-enable a module in a specific channel',
            options: [
                {
                    name: 'module',
                    description: 'The name of the module to enable in channel',
                    type: 3, // STRING
                    required: true,
                },
                {
                    name: 'channel',
                    description: 'Channel to re-enable module in (defaults to current channel)',
                    type: 7, // CHANNEL
                    required: false,
                },
            ],
            handler: async (interaction: any) => {
                if (!checkAdmin(interaction)) {
                    await interaction.reply({
                        content: 'You do not have permission to configure modules.',
                        ephemeral: true,
                    });
                    return;
                }

                const guildId = interaction.guildId;
                if (!guildId) {
                    await interaction.reply({
                        content: 'This command can only be used in a server.',
                        ephemeral: true,
                    });
                    return;
                }

                const moduleName = interaction.options.getString('module')?.trim();
                const targetMod = moduleLoader.getModule(moduleName);
                if (!targetMod) {
                    await interaction.reply({
                        content: `Module \`${moduleName}\` does not exist. Use \`/module_list\` to see available modules.`,
                        ephemeral: true,
                    });
                    return;
                }

                const targetChannel = interaction.options?.getChannel?.('channel');
                const channelId = targetChannel?.id || interaction.channelId;
                const channelName = targetChannel?.name
                    ? `#${targetChannel.name}`
                    : `<#${channelId}>`;

                const changed = config.modules.enableModuleInChannel(
                    guildId,
                    channelId,
                    targetMod.name,
                );

                if (changed) {
                    await interaction.reply({
                        content: `✅ Module \`${targetMod.name}\` has been **re-enabled** in channel ${channelName}.`,
                        ephemeral: true,
                    });
                } else {
                    await interaction.reply({
                        content: `ℹ️ Module \`${targetMod.name}\` was not channel-disabled in ${channelName}.`,
                        ephemeral: true,
                    });
                }
            },
        });
    },
};

export default moduleDefinition;
export const module = moduleDefinition;
