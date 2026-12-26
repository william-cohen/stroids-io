import './style.css';
import { isMobile } from 'is-mobile';
import { cleanName } from '@stroids/shared';
import startGame from './game/Game';
import { fontReady } from './game/font';
import { askName } from './name/Name';
import { NameStore, suggestName } from './name/store';

/**
 * Who you play as (#109): `?name=` (the test scripts use it) skips everything and is not kept. Otherwise the name this browser
 * kept, and on the first visit a screen to choose one, before joining. If the browser keeps nothing the screen shows every time.
 */
const store = new NameStore();
const fromQuery = cleanName(new URLSearchParams(location.search).get('name'));

// Pixi measures text when it's made, so the HUD font must be loaded first.
fontReady().then(() => {
    const name = fromQuery || store.get() || askName(suggestName(), isMobile()).then((chosen) => {
        store.save(chosen);
        return chosen;
    });
    return startGame(name);
});
