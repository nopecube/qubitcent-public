import './header.ts';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { WalletApp } from './pages/WalletApp.tsx';
import { watchWalletLanguage } from './wallet-i18n.ts';
import './style.css';

// Updating a prop on one root keeps the session, signing worker and local key buffers intact.
const root = createRoot(document.getElementById('root')!);
watchWalletLanguage(t => root.render(<React.StrictMode><WalletApp t={t} /></React.StrictMode>));
