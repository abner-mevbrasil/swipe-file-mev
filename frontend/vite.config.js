import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Configuração mínima: app estático, sem backend próprio.
export default defineConfig({
  plugins: [react()],
});
