# 001 — Honor reduced motion across site and extension

- **Status**: IMPLEMENTED (reduced motion and switch focus; thumbnail/lightbox keyboard follow-up remains)
- **Commit**: 74ce6d1
- **Severity**: MEDIUM
- **Category**: Accessibility
- **Estimated scope**: 4 files, approximately 65 changed lines

## Problem

The site shortens every animation to 0.01ms, including an infinite spinner. This is not a reliable way to stop movement and removes useful color/opacity feedback. The extension has its own shadow stylesheet, so the site's media query cannot protect it. Programmatic scrolling explicitly requests smooth motion. The landing card and popup switch also retain movement under reduced motion.

Current excerpts:

```css
/* public/styles.css:657 */
animation: spin 0.75s linear infinite;
/* public/styles.css:1462 */
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
/* public/project.css:65 */
.link-card:hover { border-color: var(--blue); transform: translateY(-3px); }
/* public/project.css:120 */
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  .link-card { transition: none; }
}
/* extension/popup.html:175 */
transition: transform 150ms ease;
/* extension/content.js:2905; inside the shadow stylesheet */
animation: cdz-spin 0.75s linear infinite;
```

```js
// extension/content.js:5623
panelBody.scrollTo({ top: Math.max(0, resultCard.offsetTop - 8), behavior: 'smooth' });
// extension/content.js:6298
firstEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
```

## Target

Normal-motion appearance and timing remain as established. Reduced motion stops rotation, spatial entrances, press scaling and scrolling; color/opacity feedback remains. Fine-pointer hover remains subtle, and touch cannot produce a sticky card translation. No layout property becomes animated.

Replace the final reduced-motion block in `public/styles.css` with:

```css
@keyframes appear-reduced {
  from { opacity: 0; }
  to { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; }
  .spinner { animation: none; }
  .result { animation: appear-reduced 180ms var(--ease) both; }
  .btn-primary {
    transition: background-color 150ms var(--ease), opacity 150ms var(--ease);
  }
  .btn-primary:active:not(:disabled) { transform: none; }
  .toast, .toast.is-visible { transform: translateX(-50%); }
  .toast { transition: opacity 160ms var(--ease); }
}
```

In `public/project.css`, retain the blue border on `.link-card:hover`, but move its transform into a fine-pointer hover query. Replace the existing reduced-motion block with the following; place it after the hover query:

```css
.link-card:hover { border-color: var(--blue); }
@media (hover: hover) and (pointer: fine) {
  .link-card:hover { transform: translateY(-3px); }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  .link-card { transition: border-color 160ms ease; }
  .link-card:hover { transform: none; }
}
```

In the popup's existing inline stylesheet append:

```css
@media (prefers-reduced-motion: reduce) {
  .slider::before { transition: none; }
}
```

The checked thumb must retain `translateX(16px)`: its final position communicates state, while its travel no longer animates. The existing background-color transition stays at 150ms ease.

Inside `extension/content.js`'s shadow stylesheet append:

```css
@media (prefers-reduced-motion: reduce) {
  .spinner { animation: none; }
}
```

Alongside the utility functions near `const sleep` in `extension/content.js`, add:

```js
function motionScrollBehavior() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
}
```

Replace only the two literal `behavior: 'smooth'` occurrences cited above with `behavior: motionScrollBehavior()`. Re-evaluate the preference at each call so changing it while the page is open works without reload. Keep the existing intentional instant scrolling elsewhere unchanged.

## Repo conventions to follow

- Plain CSS and browser JavaScript; no motion library or new dependency.
- Preserve the shared `--ease: cubic-bezier(0.22, 1, 0.36, 1)` in `public/styles.css:30` and existing 120–180ms UI timings. Changing the established curve would introduce unrelated visual drift.
- `public/project.css:120` already places its reduced-motion override after responsive rules; use that ordering.
- `extension/content.js:2499–2500` creates a shadow root. Its animation override must live in that root's stylesheet, not global page CSS.

## Steps

1. Replace the reduced-motion block and add the opacity-only keyframes in `public/styles.css` exactly as specified.
2. Gate only the card hover translation and replace the reduced-motion block in `public/project.css` exactly as specified.
3. Add the popup thumb override inside `extension/popup.html`'s existing stylesheet.
4. Add the shadow spinner override, helper function and two scroll call changes in `extension/content.js`.

## Boundaries

- Do not modify markup, colors, layout, data flow, answer automation, screenshots or network behavior.
- Do not alter `extension/options.css`: its existing visible focus style and lack of motion are appropriate.
- Keyboard focus defects are a separate audit finding and outside this plan.
- Do not add dependencies, broad animation resets, `transition: all`, or animated width/height/top/left.
- If a cited excerpt has drifted since the stamped commit, stop and report before editing that location.

## Verification

- **Mechanical**: Run `node --check extension/content.js` and expect exit code 0. Run `git diff --check` and expect no whitespace errors. Review the diff: only the four files above should change during execution. No new test suite or build is needed for these reversible presentation changes.
- **Feel check**: Serve/open the existing site and load the extension using its existing development workflow. With normal motion, verify card hover, result entrance, spinner, toast and popup switch retain their prior appearance.
- In DevTools Rendering, emulate reduced motion. Show a loading state: the site and shadow-root spinners must remain still with readable loading text. A result may fade for 180ms but cannot slide. Toasts may fade for 160ms but cannot travel; their horizontal centering must remain correct. Pressing the primary button must not scale it.
- With reduced motion enabled, toggle the popup checkbox: its thumb immediately changes position and its track color still updates. Hover a project card: border feedback stays, translation does not occur.
- Open a saved result and use “show hints”: both scroll destinations are reached immediately. Toggle the system preference while the page is open and repeat to confirm it is read dynamically.
- In the Animations panel at 10% playback, confirm reduced-motion result/toast tracks change opacity only. Under touch emulation with normal motion, card taps must not leave the card translated.
- **Done when**: All checks above pass with no source changes beyond the four named files and no new motion in reduced-motion mode.
