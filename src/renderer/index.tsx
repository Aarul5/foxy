import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles/panel.css';
import './styles/terminal.css';

const root = createRoot(document.getElementById('root')!);
root.render(<App />);
