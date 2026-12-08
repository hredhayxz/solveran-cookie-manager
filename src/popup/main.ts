import '@/styles/popup.css';

/**
 * Popup entry point. The full Google-standard UI lands with the
 * google-standard-ui-themes milestone; this skeleton verifies the toolchain
 * end to end (Tailwind v4 tokens, zero-flash theme boot, module pipeline).
 */

const app = document.querySelector<HTMLDivElement>('#app');

if (app) {
  app.innerHTML = `
    <main class="p-4">
      <h1 class="text-sm font-semibold text-on-surface">Solveran Cookie Manager</h1>
      <p class="mt-2 text-[13px] text-on-surface-variant">
        Toolchain online. The cookie workspace arrives with the next milestone.
      </p>
    </main>
  `;
}
