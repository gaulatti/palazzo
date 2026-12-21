import { execFile } from 'node:child_process';
import type { WireTarget } from './condell-wire';

export type SecretRef = NonNullable<WireTarget['keyRef']>;
type ReadSecret = (secretId: string) => Promise<string>;

/** AWS CLI uses the runtime role's standard credential chain. Never include stderr or a secret in errors. */
export function readAwsSecret(secretId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('aws', ['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--output', 'json'],
      { timeout: 10_000, maxBuffer: 1024 * 1024, env: { ...process.env, AWS_PAGER: '' } },
      (error, stdout) => {
        if (error) { reject(new Error('credential unavailable')); return; }
        try {
          const value = JSON.parse(stdout);
          if (typeof value.SecretString !== 'string') throw new Error();
          resolve(value.SecretString);
        } catch { reject(new Error('credential unavailable')); }
      });
  });
}

/** Empty field selects SecretString itself; a field selects a nonempty string from a JSON object. */
export async function resolveTargetKey(ref: SecretRef, read: ReadSecret = readAwsSecret): Promise<string> {
  try {
    if (ref.provider !== 'aws-secretsmanager' || !ref.secretId) throw new Error();
    const secret = await read(ref.secretId);
    const key: unknown = ref.field ? JSON.parse(secret)[ref.field] : secret;
    if (typeof key !== 'string' || !key) throw new Error();
    return key;
  } catch { throw new Error('credential unavailable'); }
}
