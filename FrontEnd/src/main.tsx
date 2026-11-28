import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/barlow-condensed/400.css';
import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import '@fontsource/source-sans-3/400.css';
import '@fontsource/source-sans-3/500.css';
import '@fontsource/source-sans-3/600.css';
import '@fontsource/source-sans-3/700.css';
import App from './App';
import './index.css';
import { PlatformBridge } from './platform';
import { PwaInstallManager } from './pwa/install-manager';
import { registerGanaBiviServiceWorker } from './pwa/registerSW';
import { DeviceCapabilitiesService } from './services/device/device-capabilities.service';

// Inicializar captura temprana de `beforeinstallprompt` antes de montar React
PwaInstallManager.init();
void PlatformBridge.initialize();
DeviceCapabilitiesService.initialize();
registerGanaBiviServiceWorker();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
