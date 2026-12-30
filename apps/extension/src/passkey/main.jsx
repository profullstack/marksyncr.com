import React from 'react';
import { createRoot } from 'react-dom/client';
import { PasskeyPrompt } from './PasskeyPrompt.jsx';
import '../popup/styles.css';
import './window.css';

createRoot(document.getElementById('root')).render(
  <PasskeyPrompt id={window.location.hash.slice(1)} />
);
