import { Readable } from 'stream';
import { RunningExecutable } from '../RunningExecutable';

///

export interface ParserInterface {
  write(data: string): void;
  end(): Promise<void>;
  writeStdErr(data: string): Promise<boolean>;
}

export const pipeProcess2Parser = async (
  runInfo: RunningExecutable,
  parser: ParserInterface,
  unhandlerStdErrHandler: (data: string) => void,
): Promise<void> =>
  pipeOutputStreams2Parser(runInfo.process.stdout, runInfo.process.stderr, parser, unhandlerStdErrHandler);

export const pipeOutputStreams2Parser = async (
  stdout: Readable,
  stderr: Readable | undefined,
  parser: ParserInterface,
  unhandlerStdErrHandler: ((data: string) => void) | undefined,
): Promise<void> => {
  const stdoutClosed = new Promise<void>(resolve => stdout.once('close', resolve));
  const stderrClosed = stderr ? new Promise<void>(resolve => stderr.once('close', resolve)) : Promise.resolve();

  // decoding the chunks one by one would break the multibyte characters which are split between chunks
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => parser.write(chunk));

  if (stderr) {
    stderr.setEncoding('utf8');
    stderr.on('data', (c: string) => {
      parser.writeStdErr(c).then(hasHandled => {
        if (!hasHandled && unhandlerStdErrHandler) unhandlerStdErrHandler(c);
      });
    });
  }

  await stderrClosed;
  await stdoutClosed;

  // order matters
  await parser.end();
};

export const pipeOutputStreams2String = async (
  stdout: Readable,
  stderr: Readable | undefined,
): Promise<[string, string]> => {
  const stdoutClosed = new Promise<void>(resolve => stdout.once('close', resolve));
  const stderrClosed = stderr ? new Promise<void>(resolve => stderr.once('close', resolve)) : Promise.resolve();

  const stdoutBuffer: string[] = [];
  const stderrBuffer: string[] = [];

  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => stdoutBuffer.push(chunk));

  if (stderr) {
    stderr.setEncoding('utf8');
    stderr.on('data', (chunk: string) => stderrBuffer.push(chunk));
  }

  await stderrClosed;
  await stdoutClosed;

  return [stdoutBuffer.join(''), stderrBuffer.join('')];
};
