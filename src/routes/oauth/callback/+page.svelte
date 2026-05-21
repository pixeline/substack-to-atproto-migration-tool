<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { finishLogin } from '$lib/auth';

	let error = $state<string | null>(null);

	onMount(async () => {
		try {
			await finishLogin();
			await goto('/migrate', { replaceState: true });
		} catch (e) {
			error =
				e instanceof Error
					? e.message
					: 'Login session expired or invalid. Please retry from the start.';
		}
	});
</script>

<div class="mx-auto max-w-md px-6 py-16 text-center">
	{#if error}
		<h1 class="text-xl font-semibold text-ink">Sign-in didn't finish</h1>
		<p class="mt-3 text-sm text-[var(--color-muted)]">{error}</p>
		<a
			href="/"
			class="mt-6 inline-block rounded-md bg-[var(--color-accent)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--color-accent-hover)] transition"
		>
			Start again
		</a>
	{:else}
		<div class="inline-flex items-center gap-3 text-sm text-[var(--color-muted)]">
			<span class="size-2 rounded-full bg-[var(--color-accent)] animate-pulse"></span>
			Finishing sign-in…
		</div>
	{/if}
</div>
