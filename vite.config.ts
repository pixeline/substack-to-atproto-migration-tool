import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [tailwindcss(), sveltekit()],
	server: {
		// atproto OAuth loopback client_id requires the literal 127.0.0.1 (NOT localhost).
		// Force dev server to bind on 127.0.0.1 so redirect URIs stay consistent.
		host: '127.0.0.1',
		port: 5173,
		strictPort: true
	},
	test: {
		include: ['src/**/*.{test,spec}.{ts,js}'],
		environment: 'node'
	}
});
