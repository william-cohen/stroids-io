import { Text, TextStyle } from 'pixi.js';
import type { Viewport } from 'pixi-viewport';
import { FONT, SCORE_Y, SIZE, TOP, leaderSize, leaderY } from './font';

class UIOverlay {
    private static LeaderTextStyle = new TextStyle({
        fontFamily: FONT,
        fontSize: SIZE.leader,
        fill: 'white',
        align: 'center'
    });

    private static ScoreTextStyle = new TextStyle({
        fontFamily: FONT,
        fontSize: SIZE.score,
        fill: 'white',
        align: 'right'
    });

    private static PingTextStyle = new TextStyle({
        fontFamily: FONT,
        fontSize: SIZE.ping,
        fill: 'white',
        align: 'right'
    });

    private leaderText: Text;
    private pingText: Text;
    private nameText: Text;
    private scoreText: Text;
    private deathText: Text;

    constructor(canvasWidth: number, name: string) {
        this.leaderText = new Text({ text: 'Leader: ', style: UIOverlay.LeaderTextStyle });
        this.leaderText.anchor.set(0.5, 0);
        this.leaderText.position.set(canvasWidth/2, leaderY(canvasWidth));
        if (leaderSize(canvasWidth) !== SIZE.leader) {
            this.leaderText.style = UIOverlay.LeaderTextStyle.clone();
            this.leaderText.style.fontSize = leaderSize(canvasWidth);
        }

        this.pingText = new Text({ text: 'Ping: ', style: UIOverlay.PingTextStyle });
        this.pingText.anchor.set(1, 0);
        this.pingText.position.set(canvasWidth - canvasWidth/16, TOP);

        this.nameText = new Text({ text: 'Name: ' + name, style: UIOverlay.ScoreTextStyle });
        this.nameText.anchor.set(0);
        this.nameText.position.set(canvasWidth/16, TOP);

        this.scoreText = new Text({ text: 'Score: ', style: UIOverlay.ScoreTextStyle });
        this.scoreText.anchor.set(0);
        this.scoreText.position.set(canvasWidth/16, SCORE_Y);

        this.deathText = new Text({ text: 'You have died :(', style: UIOverlay.LeaderTextStyle });
        // Under the leader line, wherever that sits (a second row on phones).
        this.deathText.anchor.set(0.5, 0);
        this.deathText.position.set(canvasWidth/2, leaderY(canvasWidth) + leaderSize(canvasWidth) + 8);
        this.deathText.visible = false;

    }

    insertInto(view: Viewport) {
        view.addChild(this.leaderText);
        view.addChild(this.scoreText);
        view.addChild(this.nameText);
        view.addChild(this.pingText);
        view.addChild(this.deathText);
    }

    setLeaderText(text: string) {
        this.leaderText.text = text;
    }

    setPing(ping: number) {
        this.pingText.text = 'Ping: ' + ping;
    }
    
    setScore(score: number | string) {
        this.scoreText.text = 'Score: ' + score;
    }

    /** Show the death message (under the leader, which stays up). */
    notifyOfDeath() {
        this.deathText.visible = true;
    }

    clearDeath() {
        this.deathText.visible = false;
    }

    /** What the HUD says, for scripts. */
    texts() {
        return { leader: this.leaderText.text, score: this.scoreText.text, died: this.deathText.visible };
    }
}

export default UIOverlay;
