// @vitest-environment node
/**
 * Outside development and test, SMTP must upgrade the connection with STARTTLS (or be implicit TLS on 465): a relay that
 * does not offer STARTTLS is not sent to, and the login and the message never reach it.
 */
import net from 'node:net';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it } from 'vitest';
import { smtpTransportOptions } from '@/app/lib/services/email';

const base = { SMTP_HOST: 'smtp.example.test' };

describe('smtpTransportOptions requireTLS', () => {
  it.each([
    ['production', {}, true],
    ['production', { SMTP_PORT: '465' }, false],
    ['production', { SMTP_SECURE: 'true' }, false],
    ['test', {}, false],
    ['development', {}, false],
    ['', {}, false],
    ['staging', {}, true],
  ] as const)('NODE_ENV=%j %j is %j', (nodeEnv, extra, expected) => {
    const options = smtpTransportOptions({
      ...base,
      ...extra,
      NODE_ENV: nodeEnv,
    });
    expect(options.requireTLS).toBe(expected);
  });

  it('keeps the host, the port, the credentials and the timeouts', () => {
    const options = smtpTransportOptions({
      ...base,
      NODE_ENV: 'production',
      SMTP_PORT: '2525',
      SMTP_USER: 'user',
      SMTP_PASS: 'pass',
    });
    expect(options).toMatchObject({
      host: 'smtp.example.test',
      port: 2525,
      secure: false,
      auth: { user: 'user', pass: 'pass' },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
  });
});

/**
 * A plain SMTP server on loopback that offers AUTH, and records what the client sends. It either does not offer
 * STARTTLS, or advertises it and answers 502 when asked (so the refusal is immediate, not a handshake timeout).
 */
function listenWithoutStartTls(advertiseStartTls = false): Promise<{
  port: number;
  commands: string[];
  close: () => Promise<void>;
}> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('220 relay.example.test ESMTP\r\n');
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1');
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        commands.push(line);
        const verb = line.split(' ')[0]!.toUpperCase();
        if (verb === 'EHLO')
          socket.write(
            `250-relay.example.test\r\n${advertiseStartTls ? '250-STARTTLS\r\n' : ''}250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n`
          );
        else if (verb === 'STARTTLS')
          socket.write('502 5.5.1 STARTTLS is not available\r\n');
        else if (verb === 'AUTH') socket.write('235 ok\r\n');
        else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        port,
        commands,
        close: () =>
          new Promise<void>(done => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

describe('a relay that offers no STARTTLS', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  const send = (port: number, nodeEnv: string) =>
    nodemailer
      .createTransport(
        smtpTransportOptions({
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: String(port),
          SMTP_USER: 'user',
          SMTP_PASS: 'a-throwaway-value',
          NODE_ENV: nodeEnv,
        })
      )
      .sendMail({
        from: 'a@example.test',
        to: 'b@example.test',
        subject: 's',
        text: 'invitation link',
      });

  it('is not sent to in production: no AUTH, no MAIL FROM', async () => {
    const relay = await listenWithoutStartTls();
    close = relay.close;
    await expect(send(relay.port, 'production')).rejects.toMatchObject({
      code: 'ETLS',
    });
    const verbs = relay.commands.map(c => c.split(' ')[0]!.toUpperCase());
    expect(verbs).toContain('EHLO');
    expect(verbs).not.toContain('AUTH');
    expect(verbs).not.toContain('MAIL');
    expect(verbs).not.toContain('DATA');
  });

  it('that advertises STARTTLS and then refuses it is not sent to either: STARTTLS asked, no AUTH, no MAIL FROM', async () => {
    const relay = await listenWithoutStartTls(true);
    close = relay.close;
    await expect(send(relay.port, 'production')).rejects.toMatchObject({
      code: 'ETLS',
    });
    const verbs = relay.commands.map(c => c.split(' ')[0]!.toUpperCase());
    expect(verbs).toContain('STARTTLS');
    expect(verbs).not.toContain('AUTH');
    expect(verbs).not.toContain('MAIL');
    expect(verbs).not.toContain('DATA');
  });

  it('is sent to in test (the control: without requireTLS the login and the message go in the clear)', async () => {
    const relay = await listenWithoutStartTls();
    close = relay.close;
    await send(relay.port, 'test').catch(() => undefined);
    const verbs = relay.commands.map(c => c.split(' ')[0]!.toUpperCase());
    expect(verbs).toContain('AUTH');
    expect(verbs).toContain('MAIL');
  });

  it('control: one that advertises STARTTLS and answers 502 is refused with ETLS in test too (nodemailer does that by default, requireTLS is not what does it)', async () => {
    const relay = await listenWithoutStartTls(true);
    close = relay.close;
    await expect(send(relay.port, 'test')).rejects.toMatchObject({
      code: 'ETLS',
    });
    const verbs = relay.commands.map(c => c.split(' ')[0]!.toUpperCase());
    expect(verbs).toContain('STARTTLS');
    expect(verbs).not.toContain('AUTH');
    expect(verbs).not.toContain('MAIL');
  });
});
