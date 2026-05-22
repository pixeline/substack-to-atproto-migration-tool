<script lang="ts">
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { startSignIn, restoreSession } from "$lib/auth";

  // Leaflet is intentionally excluded for v1 — it uses its own pub.leaflet.*
  // content lexicon, so our site.standard.content.markdown body wouldn't
  // render natively in Leaflet. Metadata-only visibility there is best-effort.
  type Target = "offprint" | "pckt" | "unknown";

  let handle = $state("");
  let target = $state<Target>("offprint");
  let busy = $state(false);
  let error = $state<string | null>(null);

  // If already signed in, bounce straight to /migrate.
  onMount(async () => {
    const session = await restoreSession();
    if (session) {
      await goto("/migrate", { replaceState: true });
    }
  });

  async function onSubmit(e: Event) {
    e.preventDefault();
    error = null;
    busy = true;
    try {
      // Persist target choice — read it back on /migrate/report for the right CTA.
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("migration:target", target);
        // Stash the handle as the user typed it — used on /migrate as a
        // default publication name + URL when we don't have a display name.
        localStorage.setItem("migration:handle", handle.trim());
      }
      await startSignIn(handle);
      // startSignIn redirects; never returns. If we get here, something's off.
    } catch (e) {
      busy = false;
      error =
        e instanceof Error
          ? e.message
          : "Couldn't start sign-in. Check the handle and try again.";
    }
  }
</script>

<svelte:head>
  <title>Substack → atproto · Move your archive to the open web</title>
  <meta
    name="description"
    content="Migrate your published Substack posts into your atproto PDS. Runs in your browser; we never store your content."
  />
</svelte:head>

<section class="mx-auto max-w-2xl px-6 pt-12 pb-8">
  <p class="text-xs uppercase tracking-[0.18em] text-[var(--color-muted)] mb-3">
    Migration tool
  </p>
  <h1
    class="text-4xl sm:text-5xl font-semibold leading-[1.05] tracking-tight text-ink"
  >
    Move your Substack to the&nbsp;open web.
  </h1>
  <p class="mt-5 text-lg text-[var(--color-muted)] leading-relaxed">
    Drop your Substack export ZIP, sign in to your atproto account, walk away.
    Your published posts land in your PDS as portable long-form records —
    readable from
    <a
      href="https://offprint.app/"
      class="underline decoration-[var(--color-rule)] underline-offset-4 hover:decoration-ink hover:text-ink"
      >offprint.app</a
    >, pckt.blog, and other apps in the network.
  </p>
</section>

<section class="mx-auto max-w-2xl px-6 pb-16">
  <form
    onsubmit={onSubmit}
    class="rounded-2xl border border-[var(--color-rule)] bg-white shadow-sm p-6 sm:p-8 space-y-6"
  >
    <fieldset class="space-y-3">
      <legend class="text-sm font-medium text-ink mb-2"
        >Where are you headed?</legend
      >
      <div class="grid sm:grid-cols-3 gap-2">
        <label
          class="flex items-start gap-3 rounded-lg border border-[var(--color-rule)] p-3 cursor-pointer hover:border-ink transition has-[:checked]:border-ink has-[:checked]:bg-[var(--color-paper)]"
        >
          <input
            type="radio"
            bind:group={target}
            value="offprint"
            class="mt-0.5 accent-[var(--color-accent)]"
          />
          <div>
            <div class="text-sm font-medium text-ink">offprint.app</div>
            <div class="text-xs text-[var(--color-muted)]">
              Primary — we optimize for it
            </div>
          </div>
        </label>
        <label
          class="flex items-start gap-3 rounded-lg border border-[var(--color-rule)] p-3 cursor-pointer hover:border-ink transition has-[:checked]:border-ink has-[:checked]:bg-[var(--color-paper)]"
        >
          <input
            type="radio"
            bind:group={target}
            value="pckt"
            disabled
            class="mt-0.5 accent-[var(--color-accent)]"
          />
          <div>
            <div class="text-sm font-medium text-ink">
              pckt.blog (coming soon)
            </div>
            <div class="text-xs text-[var(--color-muted)]">
              Compatible reader
            </div>
          </div>
        </label>
        <label
          class="flex items-start gap-3 rounded-lg border border-[var(--color-rule)] p-3 cursor-pointer hover:border-ink transition has-[:checked]:border-ink has-[:checked]:bg-[var(--color-paper)]"
        >
          <input
            type="radio"
            bind:group={target}
            value="unknown"
            disabled
            class="mt-0.5 accent-[var(--color-accent)]"
          />
          <div>
            <div class="text-sm font-medium text-ink">Not sure yet</div>
            <div class="text-xs text-[var(--color-muted)]">
              We'll show you both
            </div>
          </div>
        </label>
      </div>
    </fieldset>

    <div>
      <label for="handle" class="block text-sm font-medium text-ink mb-2">
        Your atproto handle
      </label>
      <input
        id="handle"
        type="text"
        bind:value={handle}
        placeholder="alicedoe.bsky.social"
        required
        autocapitalize="off"
        autocomplete="username"
        spellcheck="false"
        class="w-full rounded-lg border border-[var(--color-rule)] px-4 py-3 text-base shadow-sm focus:border-ink focus:ring-2 focus:ring-ink/10 focus:outline-none transition"
      />
    </div>

    {#if error}
      <div
        class="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800"
        role="alert"
      >
        {error}
      </div>
    {/if}

    <button
      type="submit"
      disabled={busy || !handle.trim()}
      class="w-full rounded-lg bg-ink px-5 py-3 text-base font-medium text-white hover:bg-black/90 disabled:opacity-50 disabled:cursor-not-allowed transition flex items-center justify-center gap-2"
    >
      {#if busy}
        <span class="size-2 rounded-full bg-white/70 animate-pulse"></span>
        Redirecting…
      {:else}
        Sign in with atproto
      {/if}
    </button>

    <details class="text-sm text-[var(--color-muted)]">
      <summary class="cursor-pointer select-none hover:text-ink transition">
        I don't have an atproto account yet
      </summary>
      <div class="mt-3 space-y-2 leading-relaxed">
        <p>Create one in seconds — handle and PDS are yours to keep.</p>
        <ul class="list-disc pl-5 space-y-1">
          <li>
            <a
              href="https://offprint.app/"
              target="_blank"
              rel="noreferrer"
              class="underline hover:text-ink">offprint.app</a
            >
            — recommended, this is the primary destination
          </li>
          <li>
            <a
              href="https://bsky.app/"
              target="_blank"
              rel="noreferrer"
              class="underline hover:text-ink">bsky.app</a
            >
            — generic Bluesky account, works fine
          </li>
        </ul>
        <p class="text-xs">Then come back here with your handle.</p>
      </div>
    </details>
  </form>

  <div class="mt-8 text-xs text-[var(--color-muted)] grid sm:grid-cols-3 gap-4">
    <div>
      <div class="font-medium text-ink mb-1">Local</div>
      <p>Everything runs in your browser. No backend touches your content.</p>
    </div>
    <div>
      <div class="font-medium text-ink mb-1">Reversible</div>
      <p>Records land in your own PDS. You own them; you can delete them.</p>
    </div>
    <div>
      <div class="font-medium text-ink mb-1">Subscribers stay yours</div>
      <p>
        We refuse to read <code>subscribers.csv</code>. No marketing list
        extraction.
      </p>
    </div>
  </div>
</section>
