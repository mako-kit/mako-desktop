import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { bootstrapTheme } from './hooks/useTheme.js';
import { startMessageBridge } from './lib/message-bridge.js';
import './styles.css';
import './highlight.css';

startMessageBridge();
const initialTheme = bootstrapTheme();

createRoot(document.getElementById('root')).render(<App initialTheme={initialTheme} />);
