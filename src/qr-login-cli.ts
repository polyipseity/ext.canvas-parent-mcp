#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { finishOobLogin, startOobLogin } from './oob-login.js';
import { qrLogin } from './qr-login.js';
import { run, type CliIo } from './qr-login-cli-main.js';

const io: CliIo = {
  write: (stream, text) => (stream === 'out' ? process.stdout : process.stderr).write(text),
  isTty: process.stdin.isTTY === true,
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').trim();
  },
  readPrompt: (question) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      let answered = false;
      rl.question(question, (answer) => {
        answered = true;
        rl.close();
        resolve(answer);
      });
      // `close()` in the question callback emits 'close' synchronously, so this
      // handler must stay inert once the question has been answered.
      rl.once('close', () => {
        if (!answered) resolve('');
      });
    }),
  qrLogin,
  startOobLogin,
  finishOobLogin,
};

run(process.argv.slice(2), io).then((code) => process.exit(code));
