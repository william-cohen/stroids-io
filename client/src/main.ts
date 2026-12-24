import './style.css';
import startGame from './game/Game';
import { fontReady } from './game/font';

const username = new URLSearchParams(location.search).get('name') || 'TestDev_' + Math.floor(Math.random() * 10);
// Pixi measures text when it's made, so the HUD font must be loaded first.
fontReady().then(() => startGame(username));
