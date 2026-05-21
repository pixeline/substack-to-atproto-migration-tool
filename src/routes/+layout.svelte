<script lang="ts">
	import favicon from '$lib/assets/favicon.svg';
	import '../app.css';

	let { children } = $props();
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
	<link
		rel="preconnect"
		href="https://rsms.me/"
		crossorigin="anonymous"
	/>
	<link rel="stylesheet" href="https://rsms.me/inter/inter.css" />
</svelte:head>

<div class="min-h-dvh flex flex-col">
	<header class="border-b border-[var(--color-rule)]">
		<div class="mx-auto max-w-3xl px-6 py-4 flex items-center justify-between">
			<a href="/" class="font-semibold text-base tracking-tight text-ink">
				<span class="text-ink">Substack</span>
				<span class="text-[var(--color-muted)] mx-1">→</span>
				<span class="text-ink">atproto</span>
			</a>
			<nav class="text-sm text-[var(--color-muted)]">
				<a
					href="https://github.com/musicjunkieg/astro-standard-site"
					target="_blank"
					rel="noreferrer"
					class="hover:text-ink transition"
				>
					About
				</a>
			</nav>
		</div>
	</header>

	<main class="flex-1">
		{@render children()}
	</main>

	<footer class="border-t border-[var(--color-rule)] mt-12">
		<div
			class="mx-auto max-w-3xl px-6 py-6 text-xs text-[var(--color-muted)] flex flex-col gap-1"
		>
			<p>
				Runs entirely in your browser. Your Substack export and atproto credentials never touch
				our servers; we only proxy image fetches from Substack's CDN.
			</p>
			<p class="opacity-60">Open-source · MIT · No tracking · No subscribers.csv</p>
		</div>
	</footer>
</div>
