import { useEffect, type JSX } from 'react';
import { watchDocument } from './appearance';

export function App(): JSX.Element {
  // Appearance follows the system theme and other tabs; `data-hidden` pauses the galaxy effects in a hidden tab.
  useEffect(() => watchDocument(window), []);
  return <h1>Orbit</h1>;
}
