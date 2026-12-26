import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { COSEALG, isoCBOR } from '@simplewebauthn/server/helpers';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();
const b64url = (data: Uint8Array) => Buffer.from(data).toString('base64url');

/**
 * A software passkey: a real key that makes the same registration and sign-in responses a browser authenticator
 * would, so the server's WebAuthn checks run unchanged in tests.
 */
export class SoftwareAuthenticator {
  readonly id = randomBytes(16);
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  counter = 0;

  /**
   * `userVerified` says whether the person proved who they are to the device (a PIN or fingerprint) or only touched it;
   * `transports` are the ways the browser says it can reach the device, which some browsers leave out (an empty list here);
   * `algorithm` is the COSE algorithm its public key names, whatever the server asked for: RS256 gets an RSA key and
   * any other a P-256 one, so only ES256 and RS256 devices can go on to sign in.
   */
  constructor(
    private readonly origin: string,
    private readonly device: { userVerified?: boolean; transports?: string[]; algorithm?: number } = {}
  ) {
    const pair = device.algorithm === COSEALG.RS256 ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
  }

  private get flags(): number {
    return this.device.userVerified === false ? 0x01 : 0x05;
  }

  get credentialId(): string {
    return b64url(this.id);
  }

  private authData(rpId: string, flags: number, attested?: Buffer): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count, ...(attested ? [attested] : [])]);
  }

  private clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  create(options: PublicKeyCredentialCreationOptionsJSON, origin = this.origin): RegistrationResponseJSON {
    const jwk = this.publicKey.export({ format: 'jwk' });
    const part = (value: string | undefined) => Buffer.from(String(value), 'base64url');
    const algorithm = this.device.algorithm ?? COSEALG.ES256;
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>(
        algorithm === COSEALG.RS256 ? [[1, 3], [3, algorithm], [-1, part(jwk.n)], [-2, part(jwk.e)]] : [[1, 2], [3, algorithm], [-1, 1], [-2, part(jwk.x)], [-3, part(jwk.y)]]
      )
    );
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.id.length);
    const attested = Buffer.concat([Buffer.alloc(16), idLength, this.id, Buffer.from(cose)]);
    const authData = this.authData(options.rp.id ?? new URL(origin).hostname, this.flags | 0x40, attested);
    const entries: [string, string | Uint8Array | Map<string, never>][] = [['fmt', 'none'], ['attStmt', new Map<string, never>()], ['authData', authData]];
    const attestationObject = isoCBOR.encode(new Map(entries));
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: { clientDataJSON: b64url(this.clientData('webauthn.create', options.challenge, origin)), attestationObject: b64url(attestationObject), ...(this.device.transports?.length === 0 ? {} : { transports: (this.device.transports ?? ['internal']) as never }) },
      clientExtensionResults: {}
    };
  }

  get(options: PublicKeyCredentialRequestOptionsJSON, origin = this.origin): AuthenticationResponseJSON {
    this.counter += 1;
    const authData = this.authData(options.rpId ?? new URL(origin).hostname, this.flags);
    const clientData = this.clientData('webauthn.get', options.challenge, origin);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.privateKey);
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: { clientDataJSON: b64url(clientData), authenticatorData: b64url(authData), signature: b64url(signature) },
      clientExtensionResults: {}
    };
  }
}
