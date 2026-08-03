import { execFile } from 'node:child_process';

export type CommandResult = { stdout: Buffer; stderr: string };

export type CommandOptions = { cwd?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv };

export function runCommand(
  file: string,
  args: readonly string[],
  options: CommandOptions = {}
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], {
      cwd: options.cwd,
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'buffer',
      shell: false,
      signal: options.signal,
      env: { ...process.env, ...options.env }
    }, (error, stdout, stderr) => {
      const output = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
      const errorText = String(stderr ?? '');
      if (error) {
        const failure = error as NodeJS.ErrnoException & { stdout?: Buffer; stderr?: string };
        failure.stdout = output;
        failure.stderr = errorText;
        reject(failure);
      } else {
        resolve({ stdout: output, stderr: errorText });
      }
    });
  });
}
