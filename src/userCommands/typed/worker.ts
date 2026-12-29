import { parentPort } from 'node:worker_threads';
import { compile } from './compiler';
import { CompileRequest } from './program';

parentPort!.on('message', (request: CompileRequest) => {
    parentPort!.postMessage(compile(request));
});
parentPort!.postMessage('ready');
