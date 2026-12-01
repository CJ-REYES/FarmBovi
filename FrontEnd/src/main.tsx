import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/barlow-condensed/latin-400.css';
import '@fontsource/barlow-condensed/latin-600.css';
import '@fontsource/barlow-condensed/latin-700.css';
import '@fontsource/source-sans-3/latin-400.css';
import '@fontsource/source-sans-3/latin-500.css';
import '@fontsource/source-sans-3/latin-600.css';
import '@fontsource/source-sans-3/latin-700.css';
import App from './App';
import './index.css';
import { PlatformBridge } from './platform';
import { PwaInstallManager } from './pwa/install-manager';
import { registerGanaBiviServiceWorker } from './pwa/registerSW';
import { trackKeyboardViewport } from './platform/keyboard-viewport';
import { DeviceCapabilitiesService } from './services/device/device-capabilities.service';
import { DatabaseManager } from './lib/database/db';

// Inicializar captura temprana de `beforeinstallprompt` antes de montar React
PwaInstallManager.init();
void PlatformBridge.initialize();
DeviceCapabilitiesService.initialize();
registerGanaBiviServiceWorker();
trackKeyboardViewport();

DatabaseManager.lockActiveDatabase();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
