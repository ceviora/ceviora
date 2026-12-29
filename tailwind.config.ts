// Tailwind CSS v4.1 Configuration
// Minimal configuration - theme defined in globals.css via @theme
import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './pages/**/*.{js,ts,jsx,tsx,mdx}',
    './app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  // v4 uses CSS-first configuration in globals.css @theme
  // This file is minimal and focuses on content paths
  plugins: [],
};

export default config;
