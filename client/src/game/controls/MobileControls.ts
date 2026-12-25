import { Text, TextStyle } from 'pixi.js';
import type { Viewport } from 'pixi-viewport';
import Controls from './Controls';
import { FONT } from '../font';

class MobileControls extends Controls {
    private upButton: Text;
    private leftButton: Text;
    private rightButton: Text;
    private fireButton: Text;

    constructor(canvasWidth: number, canvasHeight: number) {
        super();
        this.upButton = new Text({ text: '<', style: new TextStyle({
                fontFamily: FONT,
                fontSize: 72,
                fill: 'white',
                align: 'center'
            }) });
        this.upButton.anchor.set(0.5);
        this.upButton.position.set(7*canvasWidth/8,canvasHeight - 50);
        this.upButton.rotation = Math.PI/2;
        this.upButton.eventMode = 'static';
        this.upButton.on('pointerdown', (event) => {
            this.upButton.style.fill = 'red';
            this.set('thrust', true);
        });
        this.upButton.on('pointerup', (event) => {
            this.upButton.style.fill = 'white';
            this.set('thrust', false);
        });

        this.leftButton = new Text({ text: '<', style: new TextStyle({
                fontFamily: FONT,
                fontSize: 72,
                fill: 'white',
                align: 'center'
            }) });
        this.leftButton.anchor.set(0.5);
        this.leftButton.position.set(1*canvasWidth/8,canvasHeight - 50);
        this.leftButton.eventMode = 'static';
        this.leftButton.on('pointerdown', (event) => {
            this.leftButton.style.fill = 'red';
            this.set('left', true);
        });
        this.leftButton.on('pointerup', (event) => {
            this.leftButton.style.fill = 'white';
            this.set('left', false);
        });

        this.rightButton = new Text({ text: '>', style: new TextStyle({
                fontFamily: FONT,
                fontSize: 72,
                fill: 'white',
                align: 'center'
            }) });
        this.rightButton.anchor.set(0.5);
        this.rightButton.position.set(4*canvasWidth/8,canvasHeight - 50);
        this.rightButton.eventMode = 'static';
        this.rightButton.on('pointerdown', (event) => {
            this.rightButton.style.fill = 'red';
            this.set('right', true);
        });
        this.rightButton.on('pointerup', (event) => {
            this.rightButton.style.fill = 'white';
            this.set('right', false);
        });

        // Fire: plain until the new HUD (#73), between turn right and thrust, a little higher.
        this.fireButton = new Text({ text: 'FIRE', style: new TextStyle({ fontFamily: FONT, fontSize: 40, fill: 'white', align: 'center' }) });
        this.fireButton.anchor.set(0.5);
        this.fireButton.position.set(6 * canvasWidth / 8, canvasHeight - 140);
        this.fireButton.eventMode = 'static';
        this.fireButton.on('pointerdown', () => {
            this.fireButton.style.fill = 'red';
            this.set('fire', true);
        });
        const release = () => {
            this.fireButton.style.fill = 'white';
            this.set('fire', false);
        };
        this.fireButton.on('pointerup', release);
        this.fireButton.on('pointerupoutside', release);
    }

    insertInto(view: Viewport) {
        view.addChild(this.upButton);
        view.addChild(this.leftButton);
        view.addChild(this.rightButton);
        view.addChild(this.fireButton);
    }
}

export default MobileControls;
