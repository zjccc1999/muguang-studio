import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/base.css';
import './styles/pages.css';
import './styles/studio.css';
import './styles/script-image.css';
import './styles/admin.css';
import './styles/style-picker.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App/>
  </React.StrictMode>
);
