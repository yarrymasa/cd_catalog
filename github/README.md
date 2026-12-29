# Discoteca — Catálogo de CDs (PWA)

Aplicação web progressiva (PWA) mobile-first em HTML, CSS e JavaScript puro para catalogar uma coleção pessoal de CDs offline.

## Ficheiros incluídos

- `index.html` — Aplicação completa (HTML, CSS e JavaScript integrados num único ficheiro)
- `manifest.json` — Manifesto PWA com caminhos relativos compatível com GitHub Pages
- `sw.js` — Service Worker para funcionamento offline
- `icon.svg` — Ícone vetorial para separadores do navegador
- `apple-touch-icon.png` (180×180) — Ícone obrigatório para Safari iOS
- `pwa-192x192.png` (192×192), `pwa-512x512.png` (512×512) e `pwa-maskable-512x512.png` (512×512) — Ícones para Chrome Android e instalação

## Publicar no GitHub Pages

1. Carregue todos os ficheiros desta pasta para a raiz do seu repositório GitHub.
2. No repositório, aceda a **Settings → Pages**.
3. Em **Build and deployment**, escolha **Deploy from a branch**, selecione `main` e a pasta `/ (root)`, e guarde.
4. Aceda ao endereço HTTPS gerado (`https://<utilizador>.github.io/<repositorio>/`) no telemóvel para usar a câmara e instalar a app.
