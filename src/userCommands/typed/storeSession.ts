import { UserCommandStorage } from '../storage';
import {
    CommandPersistenceData,
    DEFAULT_GLOBAL_PERSISTENCE_LIMIT,
    DEFAULT_PER_USER_PERSISTENCE_LIMIT,
    UserCommandJson,
} from '../types';
import { CommandRuntimeError } from './values';
import { LIMITS } from './program';

type Stored = string | number | boolean;

/**
 * Saved data as seen by one run of a command. The data is read again after every `flush`, and `flush` is
 * called before each wait, so two runs of the same command never overwrite each other's changes.
 */
export class StoreSession {
    private data?: CommandPersistenceData;
    private dirty = false;

    constructor(
        private storage: UserCommandStorage,
        private cmd: UserCommandJson,
        private userId: string,
        private isRegistered: () => boolean,
    ) {}

    public read(scope: 'global' | 'user', key: string): Stored | undefined {
        const values = scope === 'global' ? this.load().global : this.load().users[this.userId];
        return values && Object.hasOwn(values, key) ? values[key] : undefined;
    }

    public write(scope: 'global' | 'user', key: string, value: Stored): void {
        const values = scope === 'global' ? this.load().global : this.userValues();
        const limit =
            scope === 'global'
                ? (this.cmd.metadata.persistenceLimits?.global ?? DEFAULT_GLOBAL_PERSISTENCE_LIMIT)
                : LIMITS.storeKeysPerUser;
        if (!Object.hasOwn(values, key) && Object.keys(values).length >= limit) {
            const name = scope === 'global' ? 'store' : 'myStore';
            throw new CommandRuntimeError(
                `"${key}" cannot be saved: ${name} can have at most ${limit} keys.`,
            );
        }
        // The old engine only knows text and numbers, but reads booleans without problems
        values[key] = value as string | number;
        this.dirty = true;
    }

    public flush(): void {
        if (this.dirty && this.data && this.isRegistered()) {
            this.storage.savePersistence(this.cmd.metadata.name, this.data);
        }
        this.data = undefined;
        this.dirty = false;
    }

    private load(): CommandPersistenceData {
        this.data ??= this.storage.loadPersistence(this.cmd.metadata.name);
        return this.data;
    }

    /** Returns the user's values, removing the user added first if there are too many. */
    private userValues(): Record<string, string | number> {
        const { users, userOrder } = this.load();
        if (!users[this.userId]) {
            const limit =
                this.cmd.metadata.persistenceLimits?.perUser ?? DEFAULT_PER_USER_PERSISTENCE_LIMIT;
            while (userOrder.length > 0 && userOrder.length >= limit) {
                delete users[userOrder.shift()!];
            }
            users[this.userId] = {};
            userOrder.push(this.userId);
        }
        return users[this.userId];
    }
}
