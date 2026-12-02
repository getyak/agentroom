import { defineConfig } from 'vite';
import { matrixWebPolicy, matrixWebCsp } from './policy.mjs';

export default defineConfig(({ mode }) => {
  const policy = matrixWebPolicy(process.env, mode === 'test');
  const csp = matrixWebCsp(policy);
  return {
    define: { __MATRIX_WEB_POLICY__: JSON.stringify(policy),
      __MATRIX_WEB_IMAGE_SEND__: process.env.AGENTROOM_MATRIX_WEB_IMAGE_SEND === '1',
      __MATRIX_WEB_TEXT_FILE_SEND__: process.env.AGENTROOM_MATRIX_WEB_TEXT_FILE_SEND === '1' },
    build: { assetsInlineLimit: 0, target: 'es2023' },
    server: { host: '127.0.0.1', strictPort: true },
    plugins: [{
      name: 'matrix-web-origin-policy',
      transformIndexHtml: html => html.replace('<!-- MATRIX_WEB_CSP -->',
        `<meta http-equiv="Content-Security-Policy" content="${csp}">`),
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: '_headers', source: [
          '/*', `  Content-Security-Policy: ${csp}; frame-ancestors 'none'`,
          '  Referrer-Policy: no-referrer', '  X-Content-Type-Options: nosniff',
          '  X-Frame-Options: DENY', '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
          '  Cache-Control: no-store', '',
        ].join('\n') });
      },
    }],
  };
});
