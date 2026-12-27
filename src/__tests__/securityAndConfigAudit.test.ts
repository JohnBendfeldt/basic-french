import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { levenshteinDistance, normalizeFrenchText, normalizeEnglishAnswer } from '../utils/frenchText';
import { ProgressService } from '../services/progressService';
import { isSafeHttpsUrl } from '../services/supabaseClient';
import { getLocalAudioUrl } from '../data/audioManifest';

const ROOT_DIR = path.resolve(__dirname, '../..');

describe('Production Security, Netlify Pre-Deploy Gate & PostgreSQL RLS Audit', () => {
  it('enforces pre-deploy npm test gate, basicfrench.org HTTPS redirects, CORP, and strict OWASP CSP in netlify.toml', () => {
    const netlifyToml = fs.readFileSync(path.join(ROOT_DIR, 'netlify.toml'), 'utf-8');

    expect(netlifyToml).toContain('command = "npm test && npm run build"');
    expect(netlifyToml).toContain('https://basicfrench.org/:splat');
    expect(netlifyToml).toContain('X-Frame-Options = "DENY"');
    expect(netlifyToml).toContain('X-Content-Type-Options = "nosniff"');
    expect(netlifyToml).toContain('Cross-Origin-Opener-Policy = "same-origin-allow-popups"');
    expect(netlifyToml).toContain('Cross-Origin-Resource-Policy = "same-origin"');
    expect(netlifyToml).toContain('Cross-Origin-Resource-Policy = "cross-origin"');
    expect(netlifyToml).toContain('Strict-Transport-Security = "max-age=63072000; includeSubDomains; preload"');
    expect(netlifyToml).toContain('for = "/*.html"');
    const globalHeadersBlock = netlifyToml.split('for = "/sitemap.xml"')[0];
    expect(globalHeadersBlock).toContain('Cache-Control = "no-cache, no-store, must-revalidate"');

    const cspMatch = netlifyToml.match(/Content-Security-Policy\s*=\s*"([^"]+)"/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1];

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('upgrade-insecure-requests');

    const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src')) || '';
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc).toContain('https://static.cloudflareinsights.com/beacon.min.js');
    expect(scriptSrc).not.toContain('*.cloudflareinsights.com');

    const connectSrc = csp.split(';').find((d) => d.trim().startsWith('connect-src')) || '';
    expect(connectSrc).not.toContain('accounts.google.com');
    expect(connectSrc).not.toContain('login.microsoftonline.com');
    expect(connectSrc).not.toContain('github.com');
    expect(connectSrc).toContain('https://cloudflareinsights.com');
    expect(connectSrc).not.toContain('http://cloudflareinsights.com');
  });

  it('contains zero inline executable <script> tags in index.html, public/privacy/index.html, and public/terms/index.html', () => {
    const htmlFiles = [
      'index.html',
      'public/privacy/index.html',
      'public/terms/index.html',
    ];

    for (const relPath of htmlFiles) {
      const html = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf-8');
      const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
      for (const tag of scriptTags) {
        const isJsonLd = /type=["']application\/ld\+json["']/i.test(tag);
        const isExternalModule = /\bsrc=["'][^"']+["']/i.test(tag);
        expect(isJsonLd || isExternalModule).toBe(true);
      }
    }

    // Static legal pages link back to Basic French and Basic Language School
    const privacyHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/privacy/index.html'), 'utf-8');
    const termsHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/terms/index.html'), 'utf-8');
    expect(privacyHtml).toContain('https://basiclanguage.school');
    expect(termsHtml).toContain('https://basiclanguage.school');
  });

  it('enforces Row-Level Security, PUBLIC/anon privilege revocation, and CHECK constraints in docs/schema.sql', () => {
    const schemaSql = fs.readFileSync(path.join(ROOT_DIR, 'docs/schema.sql'), 'utf-8');

    expect(schemaSql).toContain('ALTER TABLE public.quiz_sessions ENABLE ROW LEVEL SECURITY;');
    expect(schemaSql).toContain('ALTER TABLE public.word_progress ENABLE ROW LEVEL SECURITY;');
    expect(schemaSql).toContain('REVOKE ALL ON public.quiz_sessions FROM PUBLIC, authenticated;');
    expect(schemaSql).toContain('REVOKE ALL ON public.word_progress FROM PUBLIC, authenticated;');
    expect(schemaSql).toContain('REVOKE ALL ON public.quiz_sessions FROM anon;');
    expect(schemaSql).toContain('REVOKE ALL ON public.word_progress FROM anon;');
    expect(schemaSql).toContain('auth.uid() = user_id');
    expect(schemaSql).toContain('mastery_level BETWEEN 0 AND 5');
    expect(schemaSql).toContain('times_correct BETWEEN 0 AND 1000000');
    expect(schemaSql).toContain("language_id ~ '^[a-z]{2,5}$'");
  });

  it('configures GitHub Actions CI to run npm test and npm run build on push and pull_request', () => {
    const ciYaml = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows/ci.yml'), 'utf-8');
    expect(ciYaml).toContain('npm test');
    expect(ciYaml).toContain('npm run build');
  });

  describe('Input Hardening, Prototype Guards & Service Worker No-Reload Regression', () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it('never triggers window.location.reload from service worker controllerchange in src/index.tsx', () => {
      const indexTsx = fs.readFileSync(path.join(ROOT_DIR, 'src/index.tsx'), 'utf-8');
      expect(indexTsx).not.toContain('window.location.reload');
      expect(indexTsx).not.toContain('controllerchange');
    });

    it('rejects credentialed and control-character HTTPS URLs in isSafeHttpsUrl', () => {
      expect(isSafeHttpsUrl('https://user:pass@auth.basiclanguage.school')).toBe(false);
      expect(isSafeHttpsUrl('https://auth.basiclanguage.school/\nfoo')).toBe(false);
    });

    it('guards audioManifest lookups against Object.prototype keys', () => {
      for (const protoKey of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
        expect(getLocalAudioUrl(protoKey)).toBeNull();
        expect(getLocalAudioUrl('bonjour', protoKey)).toBe('/audio/examples/bonjour.mp3');
      }
    });

    it('bounds 20,000-character bad inputs in levenshteinDistance and text normalizers', () => {
      expect(levenshteinDistance('a'.repeat(20000), 'b'.repeat(20000))).toBe(250);
      expect(normalizeFrenchText('('.repeat(20000)).length).toBeLessThanOrEqual(500);
      expect(normalizeEnglishAnswer('('.repeat(20000)).length).toBeLessThanOrEqual(500);
    });

    it('sanitizes unsafe localStorage keys, arrays, and out-of-range metrics in ProgressService', async () => {
      await ProgressService.recordWordAttempt({
        category: 'phrases',
        wordId: 'constructor',
        prompt: 'bonjour',
        answer: 'hello',
        isCorrect: true,
      });
      await ProgressService.recordWordAttempt({
        category: 'phrases',
        wordId: '__proto__',
        prompt: 'merci',
        answer: 'thanks',
        isCorrect: true,
      });
      expect(localStorage.getItem('french_word_progress')).toBeNull();

      localStorage.setItem(
        'french_word_progress',
        JSON.stringify({
          __proto__: { wordId: '__proto__', masteryLevel: 5 },
          constructor: { wordId: 'constructor', masteryLevel: 5 },
          badArray: [1, 2, 3],
          ok_word: { wordId: 'ok_word', masteryLevel: 99, timesCorrect: -3 },
        })
      );
      localStorage.setItem(
        'french_quiz_sessions',
        JSON.stringify([
          null,
          'bad',
          { category: 'phrases', score: 999, totalQuestions: 10, percentage: 999 },
        ])
      );

      const mastered = await ProgressService.getMasteredWordIds();
      expect(mastered.has('ok_word')).toBe(true);
      expect(mastered.has('constructor')).toBe(false);
      expect(mastered.has('__proto__')).toBe(false);

      const stats = await ProgressService.getUserStats();
      expect(stats.wordsMasteredCount).toBe(1);
      expect(stats.recentSessions[0].score).toBe(10);
      expect(stats.recentSessions[0].percentage).toBe(100);
    });

    it('overrides transitive deepmerge with fail-closed prototype guard (GHSA-gcqx-w48m-w2h4)', async () => {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf-8'));
      expect(pkgJson.devDependencies.deepmerge).toBe('file:vendor/deepmerge');
      expect(pkgJson.overrides.deepmerge).toBe('$deepmerge');

      const { default: deepmerge } = await import('deepmerge');
      const hostile = JSON.parse(
        '{"__proto__":{"isAdmin":true},"constructor":{"isAdmin":true},"prototype":{"isAdmin":true},"safe":{"ok":true}}'
      ) as Record<string, unknown>;

      const fromNullProto = deepmerge(Object.create(null) as Record<string, unknown>, hostile);
      expect(Object.getPrototypeOf(fromNullProto)).toBe(Object.prototype);
      expect(fromNullProto.isAdmin).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(fromNullProto, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(fromNullProto, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(fromNullProto, 'prototype')).toBe(false);
      expect(fromNullProto.safe).toEqual({ ok: true });

      const fromNullPlaceholder = deepmerge({ session: null } as Record<string, unknown>, { session: hostile });
      expect(Object.getPrototypeOf(fromNullPlaceholder.session)).toBe(Object.prototype);
      expect((fromNullPlaceholder.session as Record<string, unknown>).isAdmin).toBeUndefined();
      expect((fromNullPlaceholder.session as Record<string, unknown>).safe).toEqual({ ok: true });

      const fromHostileTarget = deepmerge(hostile, { extra: 1 });
      expect(Object.getPrototypeOf(fromHostileTarget)).toBe(Object.prototype);
      expect(fromHostileTarget.isAdmin).toBeUndefined();
      expect(fromHostileTarget.extra).toBe(1);
      expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    });

    it('declares the unified Basic Language School Microsoft Entra ID applicationId without extensionless duplicate', () => {
      for (const relPath of [
        'public/well-known/microsoft-identity-association.json',
        'public/.well-known/microsoft-identity-association.json',
      ]) {
        const associationPath = path.join(ROOT_DIR, relPath);
        const association = JSON.parse(fs.readFileSync(associationPath, 'utf-8')) as {
          associatedApplications: Array<{ applicationId: string }>;
        };
        expect(association.associatedApplications).toEqual([
          { applicationId: 'a4ff7ff6-3e93-4ae9-9f42-76dda177d903' },
        ]);
      }
      expect(fs.existsSync(path.join(ROOT_DIR, 'public/well-known/microsoft-identity-association'))).toBe(false);
      expect(fs.existsSync(path.join(ROOT_DIR, 'public/.well-known/microsoft-identity-association'))).toBe(false);
    });

    it('configures optional build-time Cloudflare Web Analytics with strict token validation', () => {
      const viteConfig = fs.readFileSync(path.join(ROOT_DIR, 'vite.config.ts'), 'utf-8');
      const envExample = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf-8');

      expect(viteConfig).toContain('cloudflareWebAnalyticsPlugin()');
      expect(viteConfig).toContain("apply: 'build'");
      expect(viteConfig).toContain('/^[A-Za-z0-9_-]{16,128}$/');
      expect(viteConfig).toContain('https://static.cloudflareinsights.com/beacon.min.js');
      expect(envExample).toMatch(/^VITE_CF_WEB_ANALYTICS_TOKEN=$/m);
    });
  });
});
