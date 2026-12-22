import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Security header verification for the frontend hosting configuration.
 *
 * These tests assert that `vercel.json` declares the agreed security headers
 * and Content-Security-Policy directives. They are intentionally static
 * (they read the deployment config rather than making network requests) so
 * they run in CI without a deployed environment.
 *
 * Manual verification checklist (run against a preview deployment):
 *   1. `curl -sI https://<preview-url>/` and confirm the presence of:
 *        - Content-Security-Policy
 *        - X-Frame-Options: DENY
 *        - X-Content-Type-Options: nosniff
 *        - Referrer-Policy: strict-origin-when-cross-origin
 *        - Permissions-Policy
 *        - Strict-Transport-Security (on HTTPS)
 *   2. Open the app in a browser and confirm the console reports no CSP
 *      violations on initial load (static assets, fonts, styles).
 *   3. Connect each supported wallet provider (browser extension and
 *      WalletConnect) and confirm the connection flow completes without
 *      CSP errors. WalletConnect requires `connect-src` to include its
 *      relay origin and `frame-src`/`child-src` allowances where the
 *      provider injects an iframe.
 *   4. Trigger an RPC read (e.g. load balances) and confirm the configured
 *      RPC origin is permitted by `connect-src`.
 *   5. Attempt to embed the app in an iframe from another origin and confirm
 *      it is blocked (framing restriction).
 *   6. Confirm `object-src 'none'` and `base-uri 'self'` are enforced.
 *   7. Run a production build (`npm run build`) and serve it with the same
 *      headers to confirm no build-time asset origin is missing.
 */

const vercelJsonPath = resolve(__dirname, '../../../vercel.json');

type HeaderEntry = { key: string; value: string };
type VercelConfig = {
  headers?: Array<{
    source: string;
    headers: HeaderEntry[];
  }>;
};

function loadVercelConfig(): VercelConfig {
  const raw = readFileSync(vercelJsonPath, 'utf8');
  return JSON.parse(raw) as VercelConfig;
}

function collectHeaders(config: VercelConfig): Map<string, string> {
  const map = new Map<string, string>();
  for (const block of config.headers ?? []) {
    for (const header of block.headers ?? []) {
      map.set(header.key.toLowerCase(), header.value);
    }
  }
  return map;
}

describe('vercel.json security headers', () => {
  const config = loadVercelConfig();
  const headers = collectHeaders(config);

  it('declares a headers block', () => {
    expect(Array.isArray(config.headers)).toBe(true);
    expect(config.headers!.length).toBeGreaterThan(0);
  });

  it('sets framing restrictions', () => {
    const xfo = headers.get('x-frame-options');
    expect(xfo).toBeDefined();
    expect(xfo!.toUpperCase()).toBe('DENY');
  });

  it('sets X-Content-Type-Options to nosniff', () => {
    expect(headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('sets a Referrer-Policy', () => {
    const policy = headers.get('referrer-policy');
    expect(policy).toBeDefined();
    expect(policy!.length).toBeGreaterThan(0);
  });

  it('sets a Permissions-Policy', () => {
    const policy = headers.get('permissions-policy');
    expect(policy).toBeDefined();
    expect(policy!.length).toBeGreaterThan(0);
  });

  it('sets Strict-Transport-Security', () => {
    const hsts = headers.get('strict-transport-security');
    expect(hsts).toBeDefined();
    expect(hsts!.toLowerCase()).toContain('max-age=');
  });

  describe('Content-Security-Policy', () => {
    const csp = headers.get('content-security-policy') ?? '';

    function directive(name: string): string | undefined {
      const parts = csp.split(';').map((p) => p.trim());
      for (const part of parts) {
        if (part.toLowerCase().startsWith(name.toLowerCase() + ' ')) {
          return part.slice(name.length).trim();
        }
      }
      return undefined;
    }

    it('is present', () => {
      expect(csp.length).toBeGreaterThan(0);
    });

    it('restricts default-src', () => {
      const value = directive('default-src');
      expect(value).toBeDefined();
      expect(value).not.toContain('*');
    });

    it('restricts script-src and avoids wildcards', () => {
      const value = directive('script-src');
      expect(value).toBeDefined();
      expect(value).not.toContain('*');
      expect(value).not.toContain("'unsafe-eval'");
    });

    it('blocks object-src', () => {
      expect(directive('object-src')).toBe("'none'");
    });

    it('restricts base-uri', () => {
      const value = directive('base-uri');
      expect(value).toBeDefined();
      expect(value).not.toContain('*');
    });

    it('restricts frame-ancestors', () => {
      const value = directive('frame-ancestors');
      expect(value).toBeDefined();
      expect(value).not.toContain('*');
    });

    it('declares connect-src for RPC and wallet providers', () => {
      const value = directive('connect-src');
      expect(value).toBeDefined();
      expect(value).not.toContain('*');
    });
  });
});

/**
 * Import hardening tests (#1306).
 *
 * These exercise the size / structural limits applied before validating or
 * displaying imported order content. The limits are defined in the import
 * module; the tests assert boundary-valid payloads are accepted and abusive
 * payloads are rejected with a concise error.
 */
import {
  validateImportPayload,
  IMPORT_LIMITS,
} from '../components/OrderImport/importValidation';

describe('order import hardening', () => {
  it('exposes documented limits', () => {
    expect(IMPORT_LIMITS.maxBytes).toBeGreaterThan(0);
    expect(IMPORT_LIMITS.maxDepth).toBeGreaterThan(0);
    expect(IMPORT_LIMITS.maxCollectionSize).toBeGreaterThan(0);
    expect(IMPORT_LIMITS.maxStringLength).toBeGreaterThan(0);
  });

  it('accepts a boundary-sized valid payload', () => {
    const payload = {
      version: 1,
      orders: [
        {
          id: 'order-1',
          label: 'x'.repeat(IMPORT_LIMITS.maxStringLength),
          items: [],
        },
      ],
    };
    const result = validateImportPayload(JSON.stringify(payload));
    expect(result.ok).toBe(true);
  });

  it('rejects oversized input before parsing', () => {
    const oversized = 'a'.repeat(IMPORT_LIMITS.maxBytes + 1);
    const result = validateImportPayload(oversized);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/size|large|bytes/i);
    }
  });

  it('rejects deeply nested structures', () => {
    let nested: unknown = {};
    for (let i = 0; i < IMPORT_LIMITS.maxDepth + 5; i += 1) {
      nested = { child: nested };
    }
    const result = validateImportPayload(JSON.stringify(nested));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/nest|depth/i);
    }
  });

  it('rejects oversized collections', () => {
    const items = Array.from(
      { length: IMPORT_LIMITS.maxCollectionSize + 1 },
      (_, i) => ({ id: `item-${i}` }),
    );
    const result = validateImportPayload(JSON.stringify({ orders: items }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/collection|items|limit/i);
    }
  });

  it('rejects malformed encodings', () => {
    const result = validateImportPayload('{"orders": [');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/invalid|parse|json/i);
    }
  });

  it('does not echo imported content in error messages', () => {
    const secret = 'SENSITIVE-IMPORTED-CONTENT';
    const result = validateImportPayload(
      JSON.stringify({ orders: [{ label: secret }], broken: true }).slice(
        0,
        IMPORT_LIMITS.maxBytes + 1,
      ),
    );
    if (!result.ok) {
      expect(result.error).not.toContain(secret);
    }
  });
});

/**
 * HTML injection and URL policy tests (#1307).
 *
 * Imported labels and metadata must render as inert text. Any URL fields
 * must be validated against a narrow scheme/explorer allowlist.
 */
import {
  sanitizeImportedText,
  validateImportedUrl,
} from '../components/OrderImport/importSanitization';

describe('imported label rendering', () => {
  it('renders script-like strings inertly', () => {
    const input = '<script>alert(1)</script>';
    const output = sanitizeImportedText(input);
    expect(output).not.toContain('<script');
    expect(output).toContain('&lt;script');
  });

  it('neutralizes event-handler payloads', () => {
    const input = '<img src=x onerror="alert(1)">';
    const output = sanitizeImportedText(input);
    expect(output).not.toMatch(/onerror\s*=/i);
    expect(output).not.toContain('<img');
  });

  it('escapes attribute-breaking quotes', () => {
    const input = '" onmouseover="alert(1)';
    const output = sanitizeImportedText(input);
    expect(output).not.toContain('" onmouseover');
  });
});

describe('imported URL policy', () => {
  it('rejects javascript: scheme', () => {
    expect(validateImportedUrl('javascript:alert(1)')).toBeNull();
  });

  it('rejects data: scheme', () => {
    expect(validateImportedUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
  });

  it('rejects vbscript: scheme', () => {
    expect(validateImportedUrl('vbscript:msgbox(1)')).toBeNull();
  });

  it('rejects unknown external hosts', () => {
    expect(validateImportedUrl('https://evil.example.com/tx/0x1')).toBeNull();
  });

  it('accepts canonical chain explorer URLs', () => {
    const url = validateImportedUrl('https://etherscan.io/tx/0xabc');
    expect(url).not.toBeNull();
    expect(url).toContain('etherscan.io');
  });
});