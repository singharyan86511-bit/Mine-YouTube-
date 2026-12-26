import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

if ('serviceWorker' in navigator) {
  const registerPWABuilderSW = () => {
    navigator.serviceWorker.register('/pwabuilder-sw.js').catch(() => {
      // Ignore registration failures in unsupported or restricted contexts
    });
  };

  if (document.readyState === 'complete') {
    registerPWABuilderSW();
  } else {
    window.addEventListener('load', registerPWABuilderSW, { once: true });
  }
}

createRoot(document.getElementById('root')!).render(<App />);
