<script module>
  export const PEEK_STEP_PX = 6; // px offset per peeking layer (diagonal: horizontal alternating + vertical), tuned for visibility
  export const MAX_PEEK_DEPTH = 2; // visual depth cap — peeks beyond this render at the same max offset, keeping the tile's footprint small and neat regardless of actual stack size
  export const PEEK_VERTICAL_PX = 2; // flat vertical offset for every peek layer (not scaled by depth) — a subtle "slightly offset" cue, kept tiny since it isn't reserved for in the grid layout
  export const STALL_MS = 12000; // an <img> load has no native timeout; treat a request that neither loads nor errors within this window as stalled
  export const PREVIEW_DELAY_MS = 150; // only fetch the embedded-preview fallback if the full thumbnail hasn't already loaded by then — avoids a wasted request on every already-cached (warm) view, where the full thumbnail resolves well under this delay
</script>

<script>
  import { untrack } from "svelte";
  import { thumbUrl, previewUrl, formatDuration } from "./api.js";
  import { formatSize } from "./exifFormat.js";
  import Stars from "./Stars.svelte";
  import BurstOverlay from "./BurstOverlay.svelte";

  let {
    item, // {id, name, rating, mtimeMs}
    box, // {x, y, width, height} from the justified layout
    pad = 0, // grid frame inset (abs children ignore CSS padding)
    size = 640, // thumb longest edge; higher zoom requests sharper
    selected = false,
    inSelection = false, // member of the multi-select set (batch export)
    showSize = false, // show the file-size pill (when sorting by size)
    stackCount = undefined, // set when this tile is a collapsed stack's cover
    inExpandedStack = false, // true when this photo is a member of a currently-expanded stack
    isCurrentCover = false, // true when this expanded member currently resolves as its stack's cover
    stackPeekItems = [], // this stack's other members (excludes the cover), for the peeking-photos visual
    stackMarginPx = 0, // horizontal margin reserved in the layout for this stack's peek layers (0 for non-stack tiles)
    // App already loaded this id's thumbnail once (thumbStatus === 'ok', reset
    // only on scan). True when a group is re-expanded after being collapsed: the
    // bytes are in the browser cache, so skip the blank→observer→spinner→fade
    // lifecycle a fresh mount would otherwise re-run and paint the cached image
    // straight away (issue #41). Measured: the re-fetches on expand are ~80%
    // cache hits (transferSize 0), yet the tiles still rebuilt from blank — this
    // is the client-side lifecycle cost, not the network.
    warm = false,
    onclick,
    oncontextmenu,
    ontoggleselect,
    onattempt,
    onsettled,
  } = $props();

  let el;
  // `warm` tiles skip the IntersectionObserver gate: set `src` at mount instead
  // of waiting for the observer to re-confirm a visibility that hasn't changed.
  // `warm` seeds these once at mount, deliberately non-reactive (a later
  // change to the `warm` prop must not retroactively rewrite in-flight local
  // state) — `untrack` tells the compiler this initial read is intentional,
  // matching Svelte 4's `export let visible = warm;` semantics.
  let visible = $state(untrack(() => warm));
  let loaded = $state(false);
  // `warm` ⇒ the image is cache-warm, so drop the fade from the first paint
  // (the `instant` class). detectCache may also set this for a cold-but-cached
  // tile, but its synchronous `complete` check is unreliable right after `src`
  // is assigned, so `warm` is the dependable signal for the re-expand case.
  let cacheHit = $state(untrack(() => warm)); // the <img> is browser-cached → skip the fade (issue #41)
  let failed = $state(false); // server 500'd, or the request stalled past STALL_MS
  let retryNonce = $state(0); // bumped by the retry click to force a fresh request past caches
  let observer;
  let stallTimer;
  let previewSrc = $state(null); // the fast-tier embedded-preview URL, set only if the full thumbnail hasn't loaded within PREVIEW_DELAY_MS
  let previewTimer;

  // Recompute the src whenever the tile is visible OR the item/size changes.
  // Svelte reuses this component across rescans (keyed by id), so `item` can
  // swap to a different file under the same id — the mtime version keeps the
  // URL correct.
  let src = $derived(
    visible
      ? thumbUrl(item.id, size, item.mtimeMs) +
          (retryNonce ? `&retry=${retryNonce}` : "")
      : null
  );
  // Is there anything in the bottom-edge overlay (rating stars, video duration,
  // or the size pill)? Drives the bottom scrim, which exists only to keep those
  // legible over a photo — so it shows behind them, and otherwise only on hover.
  let hasBottomBadge = $derived(
    item.rating > 0 || item.duration != null || (showSize && item.size != null)
  );
  $effect(() => {
    // Track ONLY `src` (a stable string). armAttempt runs untracked: it reads
    // `item` and calls `onattempt`, which synchronously updates App's thumbStatus
    // and re-renders — re-passing a fresh `item` object. If the effect tracked
    // `item`'s identity, that re-render would retrigger it → onattempt → re-render
    // → effect_update_depth_exceeded. (Svelte 4's `dispatch` was scheduled, so it
    // never re-entered; a callback prop fires synchronously.) `src` already
    // encodes id+mtime+size+retry, so it changes exactly when a new attempt is due.
    const url = src;
    if (url) untrack(() => armAttempt(url));
    return () => {
      clearTimeout(stallTimer);
      clearTimeout(previewTimer);
    };
  });

  // Each new attempt (initial load or retry) reports "pending" to the grid's
  // aggregate progress counter, resets visible state, and arms the stall
  // timer — a plain <img> has no load timeout of its own, so a request that
  // never settles (a wedged sharp/exiftool extraction under heavy scan load)
  // would otherwise leave the tile blank forever with no way to tell "still
  // loading" apart from "silently broken".
  function armAttempt(url) {
    loaded = false; // re-fade in when the source changes
    failed = false;
    previewSrc = null;
    onattempt?.({ id: item.id });
    clearTimeout(stallTimer);
    clearTimeout(previewTimer);
    stallTimer = setTimeout(() => {
      if (src === url) settle(false);
    }, STALL_MS);
    previewTimer = setTimeout(() => {
      if (src === url && !loaded && hasPreview(item))
        previewSrc = previewUrl(item.id, item.mtimeMs);
    }, PREVIEW_DELAY_MS);
  }

  /** The preview fallback is a photo's EMBEDDED EXIF thumbnail. A video hasn't
   *  got one — its poster frame is the thumbnail we are already waiting for — so
   *  asking for one is a request that can only fail, made at the exact moment the
   *  machine is already too busy to have produced the poster in time. */
  const hasPreview = (it) => it?.kind !== "video";

  function settle(ok) {
    clearTimeout(stallTimer);
    clearTimeout(previewTimer);
    // RAW thumbnails fail fast (extension check, no decode attempt) — almost
    // always well under PREVIEW_DELAY_MS — so the timer above just got
    // cancelled before it could ever fire. Without this, a RAW tile (whose
    // Retry button is suppressed, since there's nothing to retry) would be
    // left permanently blank. Falling back immediately on any failure that
    // beats the delay covers that case, and any other fast failure too.
    if (!ok && !previewSrc && hasPreview(item))
      previewSrc = previewUrl(item.id, item.mtimeMs);
    loaded = ok;
    failed = !ok;
    onsettled?.({ id: item.id, ok });
  }

  // Cache-hit fast path (issue #41). Thumbnails are served `Cache-Control:
  // immutable`, so re-mounting an already-loaded group — e.g. expanding a
  // section you just collapsed — recreates each <img> against a warm browser
  // cache. Such an <img> is already `complete` with real dimensions the instant
  // it's created, and its `load` event may not fire again. Without this, every
  // tile would restart at `loaded = false` (spinner) and fade back in over
  // 0.2s — the visible "flicker on expand". Detecting `complete` at creation
  // (a state check, not a timer) lets us mark it loaded synchronously, before
  // the first paint, and the `instant` class drops the fade so cached tiles
  // just appear. A genuinely-uncached <img> is not `complete` here, so it keeps
  // the normal spinner + fade.
  function detectCache(node) {
    if (node.complete && node.naturalWidth > 0) {
      cacheHit = true;
      settle(true);
    } else {
      cacheHit = false;
    }
  }

  function retry() {
    retryNonce += 1;
  }

  // Split alternately: chronologically-nearer non-cover members peek out
  // closer to the cover (right first, then left, then right again, ...).
  // Sliced to MAX_PEEK_DEPTH per side: every layer beyond that depth
  // renders at the same clamped offset and is therefore fully occluded
  // by the layer in front of it (same box, higher z-index) — rendering
  // them anyway would mean fetching/decoding/compositing a thumbnail
  // <img> for every extra member of a large burst for zero visible
  // effect. The ×N badge already carries the true, uncapped count.
  let rightPeekItems = $derived(
    stackPeekItems.filter((_, i) => i % 2 === 0).slice(0, MAX_PEEK_DEPTH)
  );
  let leftPeekItems = $derived(
    stackPeekItems.filter((_, i) => i % 2 === 1).slice(0, MAX_PEEK_DEPTH)
  );

  $effect(() => {
    observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            visible = true;
            observer.disconnect();
          }
        }
      },
      // A generous margin means far more tiles become "visible" (and start
      // fetching their thumbnail) than are actually on screen — compounds
      // with the outer virtualization window's own overscan (see
      // updateVisibleRange in App.svelte) after a big jump. Each extra
      // fetch competes for the server's thumbnail-generation throughput
      // (sharp/exiftool), so the visible tiles' own loads get queued
      // behind off-screen ones — on a cold cache this reads as the whole
      // screen "flickering" as images pop in over an extended window,
      // rather than the visible ones settling quickly. Smaller margin
      // still pre-fetches a bit ahead of ordinary scrolling, just not
      // several rows' worth on every side.
      { rootMargin: "150px" }
    );
    observer.observe(el);
    return () => observer?.disconnect();
  });

  // (Selection reveal is owned by App.svelte's revealSelected(), triggered by
  // active navigation only — a tile no longer scrolls the page itself. This
  // deliberately removes the old reflow-triggered re-center, which hijacked
  // the user's scroll on every metadata-driven layout change. See issue #40.)
</script>

<div
  class="thumb-wrap"
  style={`top:${box.y + pad}px;left:${box.x + pad}px;width:${box.width}px;height:${box.height}px;`}
>
  {#if src}
    {#each rightPeekItems as peekItem, i (peekItem.id)}
      <img
        src={thumbUrl(peekItem.id, size, peekItem.mtimeMs)}
        alt=""
        loading="lazy"
        class="stack-peek"
        style={`left:${stackMarginPx}px; width:calc(100% - ${2 * stackMarginPx}px); transform: translate(${Math.min(i + 1, MAX_PEEK_DEPTH) * PEEK_STEP_PX}px, ${PEEK_VERTICAL_PX}px); z-index: ${rightPeekItems.length - i};`}
      />
    {/each}
    {#each leftPeekItems as peekItem, i (peekItem.id)}
      <img
        src={thumbUrl(peekItem.id, size, peekItem.mtimeMs)}
        alt=""
        loading="lazy"
        class="stack-peek"
        style={`left:${stackMarginPx}px; width:calc(100% - ${2 * stackMarginPx}px); transform: translate(${-Math.min(i + 1, MAX_PEEK_DEPTH) * PEEK_STEP_PX}px, ${PEEK_VERTICAL_PX}px); z-index: ${leftPeekItems.length - i};`}
      />
    {/each}
  {/if}
  <button
    bind:this={el}
    class="thumb"
    class:selected
    data-id={item.id}
    title={item.name}
    style={stackMarginPx ? `inset: 0 ${stackMarginPx}px;` : ""}
    {onclick}
    {oncontextmenu}
  >
    <!-- A role="button" span, NOT a <button>: it lives inside the .thumb button,
         and Svelte 5 (rightly) rejects a button nested in a button — the browser
         silently repairs that markup, breaking the component's structure. A span
         keeps valid nesting while the class-based CSS and the .thumb:hover reveal
         are untouched; role/tabindex/keydown restore the button's keyboard use. -->
    <span
      class="select-circle"
      class:on={inSelection}
      role="button"
      tabindex="0"
      title={inSelection ? "Deselect" : "Select"}
      aria-label={inSelection ? "Deselect photo" : "Select photo"}
      aria-pressed={inSelection}
      onclick={(e) => {
        // stopPropagation is still right — the tile's own click must not also
        // fire — but the EVENT has to travel, or a modifier is lost here and
        // nothing downstream can ever see it (#253).
        e.stopPropagation();
        ontoggleselect?.(e);
      }}
      onkeydown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          // Same event, so Shift+Enter ranges exactly like Shift+click.
          ontoggleselect?.(e);
        }
      }}
    >
      {#if inSelection}✓{/if}
    </span>
    {#if src && previewSrc && !loaded}
      <img
        src={previewSrc}
        alt=""
        loading="lazy"
        class="preview"
        onerror={() => (previewSrc = null)}
      />
    {/if}
    {#if src}
      {#key `${item.id}:${item.mtimeMs}`}
        <img
          {src}
          alt={item.name}
          loading="lazy"
          class="cover"
          class:loaded
          class:instant={cacheHit}
          use:detectCache
          onload={() => settle(true)}
          onerror={() => settle(false)}
        />
      {/key}
    {/if}
    {#if !loaded && !failed && !previewSrc}
      <!-- Placeholder identity: the filename, centered over the diagonal-striped
           empty tile, until the real image (or its fast preview) paints. Doubles
           as the loading affordance the old spinner used to be — you can read
           which file a slow tile is before it renders. -->
      <span class="thumb-name" aria-hidden="true">{item.name}</span>
    {/if}
    {#if failed && item.kind !== "raw"}
      <!-- role="button" span, not <button> — same reason as .select-circle: no
           button may nest inside the .thumb button under Svelte 5. -->
      <span
        class="thumb-retry"
        role="button"
        tabindex="0"
        title="Failed to load — click to retry"
        onclick={(e) => {
          e.stopPropagation();
          retry();
        }}
        onkeydown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            retry();
          }
        }}
      >
        ⟳ Retry
      </span>
    {/if}
    <!-- Bottom scrim: a soft dark gradient anchored to the bottom edge, so the
         rating stars / duration / size pill stay legible over any photo. Shown
         only when one of those is present, or on hover — the grid stays clean
         otherwise. Paints above the cover (z-index 50), below the badges (100). -->
    <span class="thumb-shade" class:show={hasBottomBadge} aria-hidden="true"
    ></span>
    {#if item.kind === "video"}
      {#if loaded}
        <span class="play-badge" aria-hidden="true">▶</span>
      {/if}
      {#if item.duration != null}
        <span class="duration-badge">{formatDuration(item.duration)}</span>
      {/if}
    {/if}
    {#if item.rating > 0}
      <span class="badge"><Stars rating={item.rating} /></span>
    {/if}
    {#if item.hasEmbedding}
      <!-- "This photo has been read by the vision model."
           Deliberately the quietest mark on the tile: a small dot, low
           contrast, no background plate. It answers a question the user only
           asks occasionally ("has this been processed, or would embedding
           these do real work?") and must not compete with rating, stack count
           or duration, which are read constantly.
           Not rendered at all when absent — an "unread" marker would put a
           glyph on almost every tile of a fresh library, which is noise about
           the app rather than information about the photos. -->
      <span
        class="embed-dot"
        title="Read by the vision model — used for finding duplicates"
        aria-hidden="true"
      ></span>
    {/if}
    {#if stackCount}
      <BurstOverlay count={stackCount} />
    {/if}
    {#if showSize && item.size != null}
      <!-- Size pill: bottom-right (as requested when sorting by size); shifts
           up above the ×N stack badge on a cover so they don't overlap. -->
      <span class="size-badge" class:with-stack={stackCount}>
        {formatSize(item.size)}
      </span>
    {/if}
    {#if inExpandedStack}
      <BurstOverlay
        member
        isCover={isCurrentCover}
        markerTitle={isCurrentCover
          ? "Current cover for this stack — press C to unset, Escape to collapse"
          : "Part of a burst — press C to make this the cover, Escape to collapse"}
      />
    {/if}
  </button>
</div>

<style>
  .thumb-wrap {
    position: absolute;
    /* No position/size transition. Tiles are keyed by a stable entryDomId, so
       Svelte reuses each node across a layout recompute and merely rewrites this
       element's inline top/left/width/height. A transition here animated every
       such rewrite — turning each instant reflow (metadata streaming in, resize,
       zoom) into a 150ms glide of many tiles at once, which read as the grid
       being "jumpy". Snapping to the final box is correct; scroll-anchoring in
       App.svelte keeps the user's eye-point fixed so the snap is invisible. */
  }
  .thumb {
    position: absolute;
    inset: 0;
    /* Keep the sticky-header band clear when scrollIntoView() reveals this
       tile (App.svelte's revealSelected). --reveal-margin is set on the
       scroll container = one header per grouping level + breathing room. */
    scroll-margin-top: var(--reveal-margin, 44px);
    /* Explicit z-index (not auto) so this element establishes its own
       stacking context: its own border/box-shadow (the selection
       highlight) and its children (cover z-index:50, badges z-index:100)
       all paint as one unit above the peek layers (z-index 1..
       MAX_PEEK_DEPTH, siblings in .thumb-wrap), regardless of DOM order.
       Without this, .thumb's own border/box-shadow — which has no
       z-index of its own — was promoted into .thumb-wrap's shared
       stacking context at the "auto" (effectively 0) level, below the
       peek layers' explicit positive z-index, and got visually
       painted over by them. */
    z-index: 10;
    padding: 0;
    border: 2px solid transparent;
    border-radius: 4px;
    overflow: hidden;
    /* Diagonal-striped placeholder for an empty/loading tile — two nearly
       identical darks 9px apart, so it reads as a subtle texture, not a flat
       box. Fully hidden once the opaque object-fit:cover image paints over it. */
    background: repeating-linear-gradient(
      135deg,
      hsl(240 4% 11%) 0 9px,
      hsl(240 4% 14%) 9px 18px
    );
    cursor: pointer;
    outline: none;
  }
  /* The blue border means ONE thing: this is the focused tile — where the
     keyboard is. Selection membership is said by the gold checkmark alone.
     They used to share the border (focus blue, membership gold), which meant a
     tile that was both lost its focus ring to the gold: in a sea of selected
     photos you couldn't see where you were. One channel per idea. */
  .thumb.selected {
    border-color: #4c9aff;
    box-shadow: 0 0 0 2px rgba(76, 154, 255, 0.35);
  }
  .select-circle {
    position: absolute;
    top: 5px;
    right: 5px;
    z-index: 100;
    width: 20px;
    height: 20px;
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.4);
    border: 1.5px solid rgba(255, 255, 255, 0.9);
    color: #1a1400;
    border-radius: 50%;
    font-size: 0.72rem;
    font-weight: 700;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.12s;
  }
  /* Discoverable without cluttering a dense grid: the empty circle appears on
     hover and on the focused tile, and stays solid once the photo is selected. */
  .thumb:hover .select-circle,
  .thumb.selected .select-circle,
  .select-circle:focus-visible,
  .select-circle.on {
    opacity: 1;
  }
  .select-circle.on {
    background: #ffd24c;
    border-color: #ffd24c;
  }
  img.cover,
  .stack-peek {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .preview {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    border-radius: inherit;
    z-index: 1;
  }
  img.cover {
    /* inherit is correct here: img.cover is a child of .thumb, which
       has its own border-radius: 4px. */
    border-radius: inherit;
    z-index: 50;
    opacity: 0;
    transition: opacity 0.2s ease;
  }
  img.cover.loaded {
    opacity: 1;
  }
  /* Cache hit (issue #41): the tile was already loaded before this mount, so
     drop the fade entirely — it should just be there, not animate back in. */
  img.cover.instant {
    transition: none;
  }
  .stack-peek {
    /* NOT `inherit`: .stack-peek is a sibling of .thumb, a direct child
       of .thumb-wrap (which has no border-radius of its own) — inherit
       would resolve to 0 here, not .thumb's 4px. Match .thumb's radius
       explicitly instead. */
    border-radius: 4px;
    filter: brightness(0.75);
    pointer-events: none;
  }
  .badge {
    position: absolute;
    left: 5px;
    bottom: 5px;
    pointer-events: none;
  }
  /* See the markup for why this is as quiet as it is. Top-right, opposite the
     rating badge, so the two never collide. */
  .embed-dot {
    position: absolute;
    top: 6px;
    right: 6px;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.55);
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
    pointer-events: none;
    z-index: 100;
  }
  .size-badge {
    position: absolute;
    right: 5px;
    bottom: 5px;
    padding: 1px 5px;
    background: rgba(0, 0, 0, 0.72);
    color: #fff;
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
    border-radius: 3px;
    pointer-events: none;
    z-index: 100;
  }
  .size-badge.with-stack {
    bottom: 26px; /* sit just above the ×N stack badge on a cover */
  }
  /* Centered play glyph marking a video tile (the still is its poster frame). */
  .play-badge {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.4rem;
    height: 2.4rem;
    padding-left: 3px; /* optically center the triangle */
    box-sizing: border-box;
    background: rgba(0, 0, 0, 0.5);
    color: #fff;
    font-size: 1rem;
    border-radius: 50%;
    pointer-events: none;
    z-index: 100;
  }
  /* Duration pill, bottom-LEFT so it never collides with the bottom-right
     stack "×N" badge on a video that is also a burst cover. */
  .duration-badge {
    position: absolute;
    left: 5px;
    bottom: 5px;
    padding: 1px 5px;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
    border-radius: 3px;
    pointer-events: none;
    z-index: 100;
  }
  .badge {
    z-index: 100;
  }
  .thumb-name {
    position: absolute;
    inset: 0;
    margin: auto;
    width: fit-content;
    height: fit-content;
    max-width: 92%;
    /* System monospace — no external font dependency (this app is local-first);
       JetBrains Mono is honoured if the user happens to have it installed. */
    font-family: ui-monospace, "SF Mono", "JetBrains Mono", monospace;
    font-size: 10px;
    letter-spacing: 0.5px;
    color: rgba(255, 255, 255, 0.28);
    text-align: center;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    pointer-events: none;
    z-index: 2;
  }
  .thumb-shade {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 44px;
    background: linear-gradient(to top, rgba(0, 0, 0, 0.6), transparent);
    opacity: 0;
    transition: opacity 0.15s ease;
    pointer-events: none;
    z-index: 60;
  }
  .thumb-shade.show {
    opacity: 1;
  }
  .thumb:hover .thumb-shade {
    opacity: 1;
  }
  .thumb-retry {
    position: absolute;
    inset: 0;
    margin: auto;
    width: fit-content;
    height: fit-content;
    padding: 4px 8px;
    background: rgba(0, 0, 0, 0.75);
    color: #ff8a80;
    border: 1px solid rgba(255, 138, 128, 0.5);
    border-radius: 4px;
    font-size: 0.7rem;
    cursor: pointer;
    z-index: 60;
  }
  .thumb-retry:hover {
    background: rgba(0, 0, 0, 0.9);
  }
</style>
