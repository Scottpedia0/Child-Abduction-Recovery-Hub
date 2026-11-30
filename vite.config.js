import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Private AI credentials belong only to the Vercel server function.
export default defineConfig({ plugins: [react()] });
