import { Component, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/geist-mono';
import './styles.css';
import App from './App.jsx';

/** A render error shows what happened and a way back, not a blank page. */
class Boundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="crash">
        <h1>This screen failed to load</h1>
        <p>{String(this.state.error?.message ?? this.state.error)}</p>
        <button type="button" onClick={() => window.location.reload()}>Reload the page</button>
      </main>
    );
  }
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Boundary>
      <App />
    </Boundary>
  </StrictMode>,
);
