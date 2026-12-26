'use strict';

/**
 * TLS Session over Memory BIO for Android Auto Protocol (AAP).
 *
 * AAP wraps TLS 1.2 handshake records inside Channel 0 SSL_HANDSHAKE (0x0003) frames,
 * and once the handshake completes, encrypts/decrypts all subsequent AAP frame payloads
 * using the established TLS session.
 *
 * This module also includes a zero-dependency pure-JS X.509 self-signed certificate
 * generator (using Node's built-in crypto RSA-2048) so the app works out-of-the-box
 * on Windows without requiring openssl.exe, while also supporting loading custom
 * PEM certificates from ./certs/headunit.crt & ./certs/headunit.key.
 */

const crypto = require('crypto');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const { Duplex } = require('stream');
const EventEmitter = require('events');

// ============================================================================
// Minimal DER / ASN.1 X.509v3 Self-Signed Certificate Builder
// ============================================================================

function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bufOrNum) {
  let buf;
  if (typeof bufOrNum === 'number') {
    const hex = bufOrNum.toString(16);
    buf = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
  } else {
    buf = Buffer.from(bufOrNum);
  }
  // Strip leading zeros except when needed for sign bit
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  buf = buf.subarray(i);
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const tmp = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      tmp.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const s =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

function derContext(num, content) {
  return derTag(0xa0 | num, content);
}

function generateSelfSignedCert(commonName = 'AutoLab Android Auto HU') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const sha256WithRsaAlg = derSequence([derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00])]);
  const serial = derInteger(crypto.randomBytes(12));
  const name = derSequence([
    derSet([derSequence([derOid('2.5.4.3'), derUtf8(commonName)])]),
    derSet([derSequence([derOid('2.5.4.10'), derUtf8('AutoLab')])]),
  ]);

  const notBefore = new Date(Date.now() - 86400 * 1000);
  const notAfter = new Date(Date.now() + 3650 * 86400 * 1000);
  const validity = derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]);

  const tbsCertificate = derSequence([
    derContext(0, derInteger(2)), // v3
    serial,
    sha256WithRsaAlg,
    name, // issuer
    validity,
    name, // subject
    publicKey, // already DER SubjectPublicKeyInfo
  ]);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(tbsCertificate);
  const signature = signer.sign(privateKey);

  const certDer = derSequence([tbsCertificate, sha256WithRsaAlg, derBitString(signature)]);
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  return { cert: certPem, key: privateKey };
}

function loadOrCreateCerts(certsDir, prefix = 'headunit', cn = 'AutoLab Android Auto HU') {
  fs.mkdirSync(certsDir, { recursive: true });
  const certPath = path.join(certsDir, `${prefix}.crt`);
  const keyPath = path.join(certsDir, `${prefix}.key`);
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    return {
      cert: fs.readFileSync(certPath, 'utf8'),
      key: fs.readFileSync(keyPath, 'utf8'),
      certPath,
      keyPath,
      custom: true,
    };
  }
  const generated = generateSelfSignedCert(cn);
  fs.writeFileSync(certPath, generated.cert, 'utf8');
  fs.writeFileSync(keyPath, generated.key, 'utf8');
  return { ...generated, certPath, keyPath, custom: false };
}

// ============================================================================
// Memory-BIO TLS Session Wrapper
// ============================================================================

class MemoryTransport extends Duplex {
  constructor(onEncryptedOut) {
    super();
    this.onEncryptedOut = onEncryptedOut;
  }
  _read() {}
  _write(chunk, encoding, callback) {
    this.onEncryptedOut(Buffer.from(chunk));
    callback();
  }
  feedEncrypted(buf) {
    this.push(buf);
  }
}

/**
 * Wraps Node's tls.TLSSocket over a MemoryTransport so TLS records can be
 * exchanged inside AAP frames rather than directly on a raw TCP socket.
 */
class AAPTLSSession extends EventEmitter {
  /**
   * @param {object} opts
   * @param {boolean} opts.isServer - false for Head Unit (TLS client), true for Mock Phone (TLS server)
   * @param {string} opts.cert - PEM certificate
   * @param {string} opts.key - PEM private key
   */
  constructor({ isServer = false, cert, key }) {
    super();
    this.isServer = isServer;
    this.handshakeComplete = false;
    this._started = false;
    this._inEncryptCall = false;
    this._earlyHandshakeChunks = [];
    this.pendingEncryptedOut = [];
    this.pendingPlaintextIn = [];

    this.transport = new MemoryTransport((encChunk) => {
      // TLS Application Data record type is 0x17 (23); Handshake is 0x16 (22), ChangeCipherSpec is 0x14 (20).
      // Server may write its final ChangeCipherSpec/Finished/NewSessionTicket right after emitting 'secure'.
      const isAppData = this._inEncryptCall || (this.handshakeComplete && encChunk.length > 0 && encChunk[0] === 0x17);
      if (!isAppData) {
        if (this._started) {
          this.emit('handshakeData', encChunk);
        } else {
          this._earlyHandshakeChunks.push(encChunk);
        }
      } else {
        this.pendingEncryptedOut.push(encChunk);
        this.emit('encryptedData', encChunk);
      }
    });

    if (isServer) {
      this.socket = new tls.TLSSocket(this.transport, {
        isServer: true,
        cert,
        key,
        rejectUnauthorized: false,
        requestCert: true, // Phone requests HU client certificate
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
      });
    } else {
      this.socket = tls.connect({
        socket: this.transport,
        cert,
        key,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
      });
    }

    this.socket.on(isServer ? 'secure' : 'secureConnect', () => {
      this.handshakeComplete = true;
      this.emit('secure');
    });

    this.socket.on('data', (plainChunk) => {
      this.pendingPlaintextIn.push(Buffer.from(plainChunk));
      this.emit('plaintextData', Buffer.from(plainChunk));
    });

    this.socket.on('error', (err) => {
      this.emit('error', err);
    });
  }

  /**
   * Call after attaching 'handshakeData', 'secure', and 'error' listeners.
   */
  start() {
    this._started = true;
    while (this._earlyHandshakeChunks.length > 0) {
      this.emit('handshakeData', this._earlyHandshakeChunks.shift());
    }
  }

  /**
   * Feed incoming TLS handshake bytes received in an SSL_HANDSHAKE (0x0003) frame.
   */
  feedHandshake(buf) {
    this.transport.feedEncrypted(buf);
  }

  /**
   * Encrypt a plaintext AAP payload into a TLS record buffer.
   */
  encrypt(plaintextBuf) {
    return new Promise((resolve, reject) => {
      if (!this.handshakeComplete) {
        return reject(new Error('TLS handshake not complete'));
      }
      const chunks = [];
      const onEnc = (c) => chunks.push(c);
      this.on('encryptedData', onEnc);
      this._inEncryptCall = true;
      this.socket.write(plaintextBuf, (err) => {
        // Give the Duplex write callback a tick to flush all TLS records
        setImmediate(() => {
          this._inEncryptCall = false;
          this.off('encryptedData', onEnc);
          if (err) return reject(err);
          resolve(Buffer.concat(chunks));
        });
      });
    });
  }

  /**
   * Decrypt an incoming TLS record buffer from an ENCRYPTED AAP frame into plaintext.
   */
  decrypt(encryptedBuf) {
    return new Promise((resolve, reject) => {
      if (!this.handshakeComplete) {
        return reject(new Error('TLS handshake not complete'));
      }
      const chunks = [];
      const onPlain = (c) => chunks.push(c);
      const onErr = (e) => {
        cleanup();
        reject(e);
      };
      const cleanup = () => {
        this.off('plaintextData', onPlain);
        this.off('error', onErr);
      };
      this.on('plaintextData', onPlain);
      this.once('error', onErr);

      this.transport.feedEncrypted(encryptedBuf);

      // TLS records in Node decrypt synchronously / on next tick once fed into MemoryTransport
      setImmediate(() => {
        cleanup();
        resolve(Buffer.concat(chunks));
      });
    });
  }

  destroy() {
    try {
      this.socket.destroy();
      this.transport.destroy();
    } catch {}
  }
}

module.exports = {
  generateSelfSignedCert,
  loadOrCreateCerts,
  AAPTLSSession,
};
