import React from 'react'
import ReactDOM from 'react-dom/client'
import { installTauriBridge } from './api/tauriBridge'
import App from './App'
import './assets/main.css'

installTauriBridge()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
