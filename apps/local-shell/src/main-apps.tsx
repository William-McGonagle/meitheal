import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import { themes, defaultThemeSlug } from './astryx-themes';
import { AppsApp } from './AppsApp';
import './styles.css';

/** Apps UI host — CRM (and plugins) own `/`. No platform admin chrome. */
const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Missing #root');
createRoot(rootEl).render(
  <StrictMode>
    <Theme theme={themes[defaultThemeSlug]}>
      <AppsApp />
    </Theme>
  </StrictMode>,
);
