import React, { Component } from 'react';
import './App.css';
import Game from './game/Game'
import { fontReady } from './game/font'

class App extends Component {
  constructor(props: any) {
    super(props);
    //const username = prompt('Enter a username');
    const username = new URLSearchParams(location.search).get('name') || "TestDev_" + Math.floor(Math.random()*10);
    // Pixi measures text when it's made, so the HUD font must be loaded first.
    fontReady().then(() => new Game(username));
  }
  render() {
    return (
      <div className="App"></div>
    );
  }
}

export default App;
