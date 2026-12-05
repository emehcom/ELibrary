import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'org.myelibrary.app',
  appName: 'Elibrary',
  webDir: 'dist',
  server: {
    hostname: 'app.elibrary.local',
  },
};

export default config;
