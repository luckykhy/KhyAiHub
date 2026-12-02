/**
 * brand.ts — single source of truth for user-visible brand strings.
 *
 * Location: `src/shared/` is this app's cross-process layer — the renderer
 * (`src/renderer/**`) and the main/host processes (`src/main/**`, `src/host/**`)
 * both import from here (cf. shared/commandGroup.ts, shared/fileAssociation.ts
 * imported by both sides). The brand name therefore lives here so that user
 * visible strings on either side of the process boundary come from one source.
 *
 * Naming basis (why 'Khy OS', with a space — not a guess):
 *   · the product ships as `khy-os` on PyPI and `@khy-os/khy-os` on npm
 *     (project charter section four), so 'Khy OS' is the official
 *     distribution spelling;
 *   · BrandMark's aria-label (renderer/components/ui/BrandMark.tsx) and
 *     pet-fortune.json's brand.name already use this exact spelling;
 *   · the software-copyright registered name in
 *     docs/10_规范/registry/COPYRIGHT.json is a separate concern from the
 *     product UI name — the two are not bound to each other.
 *
 * What deliberately does NOT live here:
 *   · 'KhyOS' (no space) and 'khyos-desktop' (package / workspace name) are
 *     technical identifiers — paths, builds and packaging depend on them, so
 *     they are not brand strings and must not be routed through this file;
 *   · external ecosystem names (e.g. the 'ZCode' plugin-ecosystem label in
 *     the plugin marketplace) name third-party products, not this one.
 */

/** The one and only user-visible spelling of this product's name. */
export const APP_BRAND_NAME = 'Khy OS'
