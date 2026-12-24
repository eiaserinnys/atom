import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

export async function createOidcFixture() {
  const keys = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const jwk = await exportJWK(keys.publicKey);
  const provider = Fastify();
  const fixture = {
    provider, issuer: '', authorization: new URL('http://localhost'), variant: '',
    userInfoCalls: 0, subject: 'person', email: 'person@example.com', tokenEmail: undefined as string | undefined,
  };
  provider.get('/.well-known/openid-configuration', () => ({
    issuer: fixture.issuer, authorization_endpoint: fixture.issuer + '/authorize', token_endpoint: fixture.issuer + '/token', jwks_uri: fixture.issuer + '/keys', userinfo_endpoint: fixture.issuer + '/userinfo',
  }));
  provider.get('/userinfo', req => {
    fixture.userInfoCalls++;
    expect(req.headers.authorization).toBe('Bearer fixture-access');
    return {
      sub: fixture.variant === 'userinfo_mismatch' ? 'another-person' : fixture.subject,
      email: fixture.variant === 'missing_email' ? undefined : fixture.email,
      name: 'Provider Name',
      email_verified: fixture.variant === 'userinfo_unverified' ? false : undefined,
    };
  });
  provider.get('/keys', () => ({ keys: [{ ...jwk, kid: 'fixture', alg: 'RS256' }] }));
  provider.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  provider.post('/token', async req => {
    const body = new URLSearchParams(req.body as string);
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'))
      .toBe(fixture.authorization.searchParams.get('code_challenge'));
    expect(req.headers.authorization).toBe('Basic ' + Buffer.from('atom:fixture').toString('base64'));
    const id_token = await new SignJWT({
      email: fixture.variant === 'token_unverified' ? 'person@example.com' : fixture.tokenEmail,
      email_verified: fixture.variant === 'token_unverified' ? false : undefined,
      nonce: fixture.variant === 'nonce' ? 'wrong' : fixture.authorization.searchParams.get('nonce'),
    })
      .setIssuer(fixture.variant === 'issuer' ? 'https://wrong.example' : fixture.issuer)
      .setAudience(fixture.variant === 'audience' ? 'wrong' : 'atom').setSubject(fixture.subject)
      .setIssuedAt().setExpirationTime('5m').setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .sign(fixture.variant === 'signature' ? other.privateKey : keys.privateKey);
    return { id_token, access_token: 'fixture-access' };
  });
  fixture.issuer = await provider.listen({ host: '127.0.0.1', port: 0 });
  return fixture;
}
