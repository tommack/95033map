// Who's asking: Cloudflare Access (people, signed in through Access), or the EDIT_TOKEN bearer token
// (scripts and agents). Same check as the recent.95033map.com Worker's admin pages.
//
// Access puts edit.95033map.com behind its login and adds a signed token (a JWT) to every request it lets
// through. It's checked here too, so a mistake in the Access setup can't open the editors: signed by the
// team's key, for this application (ACCESS_AUD), from the team (ACCESS_TEAM_DOMAIN, e.g.
// "myteam.cloudflareaccess.com"), not expired. Unset, nothing gets in through Access.

let certs = { at: 0, keys: [] };
const CERTS_MS = 3600e3;

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const json = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

// -> the signed-in email address, or null.
export async function accessUser(req, env, now = Date.now(), fetchCerts = fetch) {
  const token = req.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  try {
    const [h, p, s] = token.split('.');
    const header = json(h), claims = json(p);
    // Either "team.cloudflareaccess.com" or, as Cloudflare's docs write it, "https://team.cloudflareaccess.com/".
    const iss = `https://${String(env.ACCESS_TEAM_DOMAIN).trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
    const aud = [].concat(claims.aud);
    if (header.alg !== 'RS256' || claims.iss !== iss || !aud.includes(env.ACCESS_AUD)) return null;
    if (!(claims.exp * 1000 > now) || (claims.nbf && claims.nbf * 1000 > now + 60e3)) return null;
    let jwk = certs.keys.find((k) => k.kid === header.kid);
    if (!jwk || now - certs.at > CERTS_MS) {
      const r = await fetchCerts(`${iss}/cdn-cgi/access/certs`);
      if (!r.ok) return null;
      certs = { at: now, keys: (await r.json()).keys || [] };
      jwk = certs.keys.find((k) => k.kid === header.kid);
    }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
    return ok ? String(claims.email || claims.sub || 'access') : null;
  } catch {
    return null;
  }
}

// Compares in constant time. An unset secret never matches.
export async function tokenOk(given, secret) {
  if (!given || !secret) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, secret].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual(a, b);
}
export const bearer = (req) => req.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/)?.[1];

// Access, or the bearer token. -> who, or null.
export async function whoIs(req, env) {
  if (await tokenOk(bearer(req), env.EDIT_TOKEN)) return 'token';
  return accessUser(req, env);
}

export const _resetCerts = () => { certs = { at: 0, keys: [] }; };   // tests
