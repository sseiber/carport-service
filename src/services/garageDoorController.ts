import { FastifyInstance } from 'fastify';
import {
    ObserveTarget,
    ActiveObserveTargets,
    ActiveObserveTargetsDefaults,
    IGarageDoorControllerConfig,
    LowGpioState,
    HighGpioState,
    GarageDoorStatus,
    ITFLunaStatus,
    TFLunaRestoreDefaultSettingsCommand,
    TFLunaRestoreDefaultSettingsPrefix,
    TFLunaSaveCurrentSettingsCommand,
    TFLunaSaveCurrentSettingsPrefix,
    TFLunaSetBaudRateCommand,
    TFLunaSetBaudRatePrefix,
    TFLunaSetSampleRateCommand,
    TFLunaSetSampleRatePrefix,
    TFLunaSoftResetCommand,
    TFLunaSoftResetPrefix,
    TFLunaGetVersionCommand,
    TFLunaGetVersionPrefix,
    TFLunaMeasurementPrefix,
    ITFLunaRestoreDefaultSettingsResponse,
    ITFLunaSaveCurrentSettingsResponse,
    ITFLunaResponse,
    ITFLunaSoftResetResponse,
    ITFLunaBaudResponse,
    ITFLunaSampleRateResponse,
    ITFLunaVersionResponse,
    ITFLunaMeasureResponse,
    TFLunaMeasurementCommand
} from '../models/index.js';
import { SerialPort } from 'serialport';
import {
    version as gpioVersion,
    Chip,
    Line
} from 'node-libgpiod';
import { MotionModel } from './motionModel.js';
import { TFLunaResponseParser } from './tfLunaResponseParser.js';
import { sleep } from '../utils/index.js';

const ServiceName = 'GarageDoorController';

// The TF-Luna answers a command within a few tens of milliseconds
const TFLunaResponseTimeoutMs = 2000;
// After a soft reset the sensor reboots and ignores commands until it is back
const TFLunaResetSettleMs = 5000;

interface ITFLunaResponseWaiter {
    resolve: (response: ITFLunaResponse) => void;
}

// How often the limit switches are read while a door travels, and how often the
// TF-Luna is sampled alongside them (every Nth switch read)
const DoorPollIntervalMs = 250;
const DoorDistanceSampleEveryPolls = 2;
// A door that has not left its starting limit switch by now did not respond to the pulse
const DoorStartGraceMs = 6000;
// After a pulse, or when first looking at a door that is between its ends, watch for
// this long before deciding which way it is moving
const DoorObserveMs = 2000;
// Which way a door is moving is judged from the change in distance over this window.
// A full travel is about 250cm in 12s of visible movement, so a moving door covers
// roughly 30cm in the window; a few cm either way is sensor jitter.
const DoorMotionWindowMs = 1500;
const DoorMotionMinSpanMs = 1000;
const DoorMovingCm = 6;
const DoorStillCm = 3;
// Near the closed end the TF-Luna stops seeing the door well before the limit switch
// engages: the reading sits at the closed distance while the door is still moving.
// A flat reading there says nothing, so wait this long for the door to either reach
// the switch or come back into view before treating it as stopped.
const DoorBlindWaitMs = 10_000;
const DoorEndMarginCm = 15;
// A door is stalled when its distance moves less than this over the window while it
// is clear of the blind zone
const DoorStallWindowMs = 3000;
const DoorStallMaxTravelCm = 4;
// The most times one open/close request will press the button. Stop, start and one
// correction cover every opener; needing more means the door is not doing what the
// pulses ask, and the answer to that is to stop pressing.
const DoorMaxSeekPulses = 3;
// After a limit switch engages, let the door settle before taking the reading that
// tunes that end's distance, and move the stored distance this far toward it
const DoorSettleMs = 1000;
const DoorLimitLearningRate = 0.25;

export enum GarageDoorMoveResult {
    // The door was already at the requested end; nothing was pulsed
    AlreadyThere = 'alreadyThere',
    // The limit switch for the requested end engaged
    Reached = 'reached',
    // The door is between its ends and there is no distance sensor to see which way
    // it is moving, so nothing was pulsed
    Refused = 'refused',
    // An actuate arrived while the door was being followed
    Interrupted = 'interrupted',
    // A request for the other end arrived and took over this door
    Superseded = 'superseded',
    // The opener was pulsed but the door never left its starting limit switch
    DidNotMove = 'didNotMove',
    // The door was on its way and then stopped part way. Nothing more was pulsed.
    Stalled = 'stalled',
    // The door was on its way and then turned back by itself, which is what an opener
    // does when its safety beam is broken or it meets an obstruction. Nothing more
    // was pulsed.
    Reversed = 'reversed',
    // The pulses did not get the door moving toward the requested end
    GaveUp = 'gaveUp',
    // The requested end was not reached within doorTravelTimeoutSec of the last pulse
    TimedOut = 'timedOut',
    Failed = 'failed'
}

export interface IGarageDoorLimits {
    closedLimit: number;
    openLimit: number;
}

export interface IGarageDoorMoveResult {
    status: GarageDoorStatus;
    result: GarageDoorMoveResult;
    pulses?: number;
    travelTimeMs?: number;
    distance?: number;
}

interface IGarageDoorMovement {
    target: GarageDoorStatus;
    interrupted: boolean;
    superseded: boolean;
    // True once the door is known to be travelling toward the target
    confirmed: boolean;
    promise?: Promise<IGarageDoorMoveResult>;
}

interface IDistanceSample {
    at: number;
    distCm: number;
}

type DoorMotion = 'toward' | 'away' | 'still' | 'blind' | 'pending';

export class GarageDoorController {
    public static createGarageDoorController(server: FastifyInstance, garageDoorId: number, garageDoorControllerConfig: IGarageDoorControllerConfig): GarageDoorController {
        server.log.info({ tags: [ServiceName] }, `Initializing garage door id:${garageDoorId}`);

        const bcm2835 = new Chip(0);
        if (!bcm2835) {
            throw new Error('Failed to initialize BCM2835');
        }

        const actuator = new Line(bcm2835, garageDoorControllerConfig.actuatorPin);
        if (!actuator) {
            throw new Error('Failed to initialize actuator');
        }

        const downState = new Line(bcm2835, garageDoorControllerConfig.downStatePin);
        if (!downState) {
            throw new Error('Failed to initialize downState');
        }

        const upState = new Line(bcm2835, garageDoorControllerConfig.upStatePin);
        if (!upState) {
            throw new Error('Failed to initialize upState');
        }

        const motionModel = new MotionModel(
            garageDoorControllerConfig.tfLunaConfig.closedLimit,
            garageDoorControllerConfig.tfLunaConfig.openLimit,
            garageDoorControllerConfig.motionModelConfig.maxSlope,
            garageDoorControllerConfig.motionModelConfig.jitterSlope
        );
        if (!motionModel) {
            throw new Error('Failed to initialize motionModel');
        }

        return new GarageDoorController(server, bcm2835, actuator, downState, upState, motionModel, garageDoorId, garageDoorControllerConfig);
    }

    private server: FastifyInstance;
    private activeObserveTargets: ActiveObserveTargets;
    private garageDoorId: number;

    private bcm2835: Chip;
    private actuator: Line;
    private downState: Line;
    private upState: Line;

    private garageDoorControllerConfig: IGarageDoorControllerConfig;
    private motionModel: MotionModel;
    private motion = 'static';
    private serialPort: SerialPort | null = null;
    private tfLunaResponseParser: TFLunaResponseParser | null = null;
    private tfLunaStatus: ITFLunaStatus;
    private tfLunaResponseWaiters = new Map<number, ITFLunaResponseWaiter[]>();
    private movement: IGarageDoorMovement | null = null;
    private learnedLimits: IGarageDoorLimits;

    constructor(
        server: FastifyInstance,
        bcm2835: Chip,
        actuator: Line,
        downState: Line,
        upState: Line,
        motionModel: MotionModel,
        garageDoorId: number,
        garageDoorControllerConfig: IGarageDoorControllerConfig
    ) {
        this.server = server;
        this.bcm2835 = bcm2835;
        this.actuator = actuator;
        this.downState = downState;
        this.upState = upState;
        this.motionModel = motionModel;
        this.activeObserveTargets = {
            ...ActiveObserveTargetsDefaults
        };
        this.garageDoorId = garageDoorId;
        this.garageDoorControllerConfig = garageDoorControllerConfig;
        this.learnedLimits = {
            closedLimit: garageDoorControllerConfig.tfLunaConfig.closedLimit,
            openLimit: garageDoorControllerConfig.tfLunaConfig.openLimit
        };
        this.tfLunaStatus = {
            restoreDefaultSettingsStatus: 0,
            saveCurrentSettingsStatus: 0,
            baudRate: 0,
            sampleRate: 0,
            version: '0.0.0',
            measurement: 0
        };
    }

    public async init(): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `Initializing garage controller ${this.garageDoorId}`);
        this.server.log.info({ tags: [ServiceName] }, `Initializing gpio ${this.bcm2835.name} - libgpiod version: ${gpioVersion}`);

        try {
            this.actuator.requestOutputMode();

            this.downState.requestInputMode();

            this.upState.requestInputMode();

            setInterval(() => {
                const motion = this.motionModel.motion;
                if (this.motion === motion) {
                    return;
                }

                this.motion = motion;

                this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Motion change: ${this.motion}`);
            }, 1000);

            this.serialPort = await this.openPort(this.garageDoorControllerConfig.tfLunaConfig.serialPort, this.garageDoorControllerConfig.tfLunaConfig.baudRate);

            // await this.restoreTFLunaSettings();

            await this.resetTFLuna();

            await this.setTFLunaBaudRate();

            // start with sampleRate === 0 to turn off sampling
            await this.setTFLunaSampleRate(0);

            await this.saveTFLunaSettings();

            await this.getTFLunaVersion();
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Error during init: ${(ex as Error).message}`);
        }
    }

    public observe(observeTargets: ActiveObserveTargets): boolean {
        this.activeObserveTargets = {
            ...observeTargets
        };

        if (this.tfLunaResponseParser) {
            this.tfLunaResponseParser.observe(this.activeObserveTargets);
        }

        return true;
    }

    public async startTFLunaMeasurement(): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `startTFLunaMeasurement start`);

        try {
            await this.setTFLunaSampleRate(this.garageDoorControllerConfig.tfLunaConfig.sampleRate);
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `Error during start measurement: ${(ex as Error).message}`);
        }
    }

    public async stopTFLunaMeasurement(): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `startTFLunaMeasurement stop`);

        try {
            await this.setTFLunaSampleRate(0);
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `Error during stop measurement: ${(ex as Error).message}`);
        }
    }

    // Returns the distance in cm, waiting for the sensor's measurement frame.
    //
    // A reading of 0 means the sensor's signal was too weak or saturated to trust
    // (see parseTriggerResponse), not that the door is 0 cm away.
    public async getTFLunaMeasurement(): Promise<number> {
        if (!this.serialPort?.isOpen) {
            throw new Error(`The TF-Luna serial port for garage door ${this.garageDoorId} is not open`);
        }

        if (this.tfLunaStatus.sampleRate !== 0) {
            // Continuous measurement is running, so the latest frame is at most one
            // sample period old. A trigger command is ignored in this mode.
            return this.tfLunaStatus.measurement;
        }

        const response = await this.sendTFLunaCommand<ITFLunaMeasureResponse>(TFLunaMeasurementCommand, Buffer.from(TFLunaMeasurementPrefix.concat([0x00])));

        return response.distCm;
    }

    // The TF-Luna distances for the door fully closed and fully open. They start from
    // the configured values and are tuned from real readings each time a limit switch
    // confirms the door reached that end. Held in memory: a restart returns to the
    // configured values.
    public get limits(): IGarageDoorLimits {
        return {
            closedLimit: Math.round(this.learnedLimits.closedLimit),
            openLimit: Math.round(this.learnedLimits.openLimit)
        };
    }

    // A raw button press. If open() or close() is waiting on this door, the pulse
    // stops or reverses it, so that wait is told to give up and report where the door is.
    public async actuate(): Promise<GarageDoorStatus> {
        if (this.movement) {
            this.server.log.info({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} actuated while moving to ${this.movement.target}, interrupting that move`);

            this.movement.interrupted = true;
        }

        try {
            await this.actuateGarageDoor();
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `Error during garage door controller actuate control: ${(ex as Error).message}`);
        }

        return this.readDoorStatus();
    }

    public async open(): Promise<IGarageDoorMoveResult> {
        return this.moveGarageDoor(GarageDoorStatus.Open);
    }

    public async close(): Promise<IGarageDoorMoveResult> {
        return this.moveGarageDoor(GarageDoorStatus.Closed);
    }

    public check(): GarageDoorStatus {
        return this.readDoorStatus(true);
    }

    private readDoorStatus(log = false): GarageDoorStatus {
        let status = GarageDoorStatus.Unknown;

        try {
            const valueDown = this.downState.getValue();
            const valueUp = this.upState.getValue();

            if (log) {
                this.server.log.info({ tags: [ServiceName] }, `GPIO pin state ${this.garageDoorControllerConfig.downStatePin} has value ${valueDown}`);
                this.server.log.info({ tags: [ServiceName] }, `GPIO pin state ${this.garageDoorControllerConfig.upStatePin} has value ${valueUp}`);
            }

            if (valueDown === LowGpioState) {
                status = GarageDoorStatus.Closed;
            }
            else if (valueUp === LowGpioState) {
                status = GarageDoorStatus.Open;
            }
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `Error during garage door controller check control: ${(ex as Error).message}`);
        }

        return status;
    }

    // open() and close() name a goal, they are not raw button presses. The opener has
    // one momentary input whose effect depends on what the door is doing: it starts a
    // resting door, and stops or reverses a moving one. So a goal is reached by
    // watching the door and pressing only when what it is doing is not what is wanted.
    //
    // A request for the other end while a door is being followed takes over: the
    // earlier request ends as 'superseded' and this one seeks its own goal.
    private async moveGarageDoor(target: GarageDoorStatus): Promise<IGarageDoorMoveResult> {
        const active = this.movement;
        if (active) {
            if (active.target === target && active.promise) {
                // A second request for the move already under way waits on the same result
                return active.promise;
            }

            this.server.log.info({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} is being moved to ${active.target}, a request for ${target} takes over`);

            active.interrupted = true;
            active.superseded = true;
            await active.promise;

            // Another request may have got in while the earlier one wound up
            if (this.movement) {
                return this.moveGarageDoor(target);
            }

            // The earlier request had the door heading for the other end, so it is
            // moving away from this goal unless it has already arrived there
            return this.startGarageDoorMovement(target, active.confirmed);
        }

        return this.startGarageDoorMovement(target, false);
    }

    private async startGarageDoorMovement(target: GarageDoorStatus, movingAway: boolean): Promise<IGarageDoorMoveResult> {
        const currentStatus = this.check();

        if (currentStatus === target) {
            this.server.log.info({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} is already ${target}, skipping actuation`);

            return {
                status: currentStatus,
                result: GarageDoorMoveResult.AlreadyThere
            };
        }

        if (currentStatus === GarageDoorStatus.Unknown && !this.serialPort?.isOpen) {
            // Between the ends, and no distance sensor to see which way the door is
            // going. A pulse could send it either way, so do not guess. 'actuate' is
            // the deliberate override.
            this.server.log.warn({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} is between its ends and has no distance sensor, refusing to actuate for ${target} - use the actuate action to pulse the opener`);

            return {
                status: currentStatus,
                result: GarageDoorMoveResult.Refused
            };
        }

        const movement: IGarageDoorMovement = {
            target,
            interrupted: false,
            superseded: false,
            confirmed: false
        };
        this.movement = movement;

        movement.promise = this.runGarageDoorMovement(movement, currentStatus, movingAway && currentStatus === GarageDoorStatus.Unknown);

        return movement.promise;
    }

    private async runGarageDoorMovement(movement: IGarageDoorMovement, startStatus: GarageDoorStatus, movingAway: boolean): Promise<IGarageDoorMoveResult> {
        try {
            return await this.seekGarageDoorGoal(movement, startStatus, movingAway);
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `Error during garage door controller ${movement.target} control: ${(ex as Error).message}`);

            return {
                status: this.readDoorStatus(),
                result: GarageDoorMoveResult.Failed
            };
        }
        finally {
            if (this.movement === movement) {
                this.movement = null;
            }
        }
    }

    // Gets the door to the goal and returns the moment its limit switch engages. Only
    // this request waits: every other request, for this door or another, is served
    // meanwhile.
    //
    // Until the door is confirmed to be heading for the goal, each look at it ends one
    // of three ways: it is heading there (confirm, and stop pressing), it is heading
    // the other way or standing still (press), or it cannot be seen (wait). Once it is
    // confirmed, nothing more is pressed whatever happens. If the door then stops or
    // turns back, something other than this service did that - the opener's safety
    // beam, an obstruction, a person at the wall button - and pressing again would be
    // overriding it. The request ends and reports what it saw.
    private async seekGarageDoorGoal(movement: IGarageDoorMovement, startStatus: GarageDoorStatus, movingAway: boolean): Promise<IGarageDoorMoveResult> {
        const goal = movement.target;
        const farEnd = goal === GarageDoorStatus.Open ? GarageDoorStatus.Closed : GarageDoorStatus.Open;
        const timeoutMs = this.garageDoorControllerConfig.doorTravelTimeoutSec * 1000;
        const startedAt = Date.now();

        let samples: IDistanceSample[] = [];
        let distance: number | undefined;
        let sensorAvailable = true;
        let poll = 0;
        let pulses = 0;
        // When the door was last pulsed, or first looked at
        let watchingSince = startedAt;
        // The last pulse was given to a door resting on the far limit switch
        let pulsedAtFarEnd = false;
        // The door has been seen off the far limit switch since the last pulse
        let departed = startStatus !== farEnd;

        const finish = (status: GarageDoorStatus, result: GarageDoorMoveResult, travelTimeMs = Date.now() - startedAt): IGarageDoorMoveResult => {
            const level = result === GarageDoorMoveResult.Reached ? 'info' : 'warn';

            this.server.log[level]({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} move to ${goal} ended: ${result}, status ${status}, ${pulses} pulse(s), after ${(travelTimeMs / 1000).toFixed(1)}s`);

            return {
                status,
                result,
                pulses,
                travelTimeMs,
                ...(distance === undefined ? {} : { distance })
            };
        };

        // Returns false when this request has already pressed as often as it may
        const pulse = async (reason: string, atFarEnd = false): Promise<boolean> => {
            if (pulses >= DoorMaxSeekPulses) {
                return false;
            }

            pulses++;
            this.server.log.info({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} seeking ${goal}: ${reason}, pulse ${pulses}`);

            await this.actuateGarageDoor();

            watchingSince = Date.now();
            pulsedAtFarEnd = atFarEnd;
            departed = !atFarEnd;
            samples = [];

            return true;
        };

        if (startStatus === farEnd) {
            await pulse(`door is ${farEnd}`, true);
        }
        else if (movingAway) {
            await pulse(`door is heading for ${farEnd}`);
        }

        for (;;) {
            await sleep(DoorPollIntervalMs);

            const status = this.readDoorStatus();

            if (status === goal) {
                // Travel time ends when the switch engages, not after the settle wait below
                const travelTimeMs = Date.now() - startedAt;

                distance = await this.learnLimit(goal) ?? distance;

                return finish(status, GarageDoorMoveResult.Reached, travelTimeMs);
            }

            if (movement.interrupted) {
                return finish(status, movement.superseded ? GarageDoorMoveResult.Superseded : GarageDoorMoveResult.Interrupted);
            }

            const watchedMs = Date.now() - watchingSince;
            if (watchedMs >= timeoutMs) {
                return finish(status, GarageDoorMoveResult.TimedOut);
            }

            if (sensorAvailable && poll++ % DoorDistanceSampleEveryPolls === 0) {
                try {
                    const distCm = await this.getTFLunaMeasurement();
                    if (distCm > 0) {
                        distance = distCm;
                        samples.push({ at: Date.now(), distCm });
                    }
                }
                catch (ex) {
                    // The limit switches still say when the door arrives
                    sensorAvailable = false;

                    this.server.log.warn({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} distance is unavailable while moving: ${(ex as Error).message}`);
                }
            }

            if (status === farEnd) {
                if (movement.confirmed || (pulses > 0 && departed)) {
                    // It left this end and has come back to it
                    return finish(status, GarageDoorMoveResult.Reversed);
                }

                if (pulses > 0 && watchedMs >= DoorStartGraceMs) {
                    return finish(status, GarageDoorMoveResult.DidNotMove);
                }

                if (pulses === 0) {
                    await pulse(`door is ${farEnd}`, true);
                }

                continue;
            }

            departed = true;

            if (!movement.confirmed && pulsedAtFarEnd) {
                // It was resting on the far switch, was pulsed, and has left the switch:
                // the only way off that switch is toward the goal
                movement.confirmed = true;
            }

            const motion = sensorAvailable ? this.classifyDoorMotion(samples, goal, watchingSince) : 'blind';

            if (movement.confirmed) {
                if (motion === 'away') {
                    return finish(status, GarageDoorMoveResult.Reversed);
                }

                if (this.isStalled(samples)) {
                    return finish(status, GarageDoorMoveResult.Stalled);
                }

                continue;
            }

            if (!sensorAvailable) {
                // Between the ends with nothing to say which way the door is going
                return finish(status, pulses === 0 ? GarageDoorMoveResult.Refused : GarageDoorMoveResult.GaveUp);
            }

            if (motion === 'toward') {
                movement.confirmed = true;

                continue;
            }

            if (watchedMs < DoorObserveMs || motion === 'pending') {
                continue;
            }

            if (motion === 'blind' && watchedMs < DoorBlindWaitMs) {
                continue;
            }

            const reason = motion === 'away' ? `door is heading for ${farEnd}` : 'door is standing still';
            if (!await pulse(reason)) {
                return finish(status, GarageDoorMoveResult.GaveUp);
            }
        }
    }

    // Which way the door is moving relative to the goal, from the distance readings
    // taken since it was last pulsed. Distance grows as the door closes.
    private classifyDoorMotion(samples: IDistanceSample[], goal: GarageDoorStatus, since: number): DoorMotion {
        const latest = samples.at(-1);
        if (!latest) {
            return 'pending';
        }

        // Skip the first moments after a pulse, while the door is still changing speed
        const window = samples.filter(sample => sample.at >= since + 500 && latest.at - sample.at <= DoorMotionWindowMs);
        if (window.length < 2 || latest.at - window[0].at < DoorMotionMinSpanMs) {
            return 'pending';
        }

        const closingCm = latest.distCm - window[0].distCm;
        const towardGoalCm = goal === GarageDoorStatus.Closed ? closingCm : -closingCm;

        if (towardGoalCm >= DoorMovingCm) {
            return 'toward';
        }

        if (towardGoalCm <= -DoorMovingCm) {
            return 'away';
        }

        if (Math.abs(closingCm) >= DoorStillCm) {
            return 'pending';
        }

        const farthest = Math.max(...window.map(sample => sample.distCm));

        return farthest >= this.learnedLimits.closedLimit - DoorEndMarginCm ? 'blind' : 'still';
    }

    // True when the door has sat still, clear of the blind zone, for the whole stall window
    private isStalled(samples: IDistanceSample[]): boolean {
        const latest = samples.at(-1);
        if (!latest || latest.at - samples[0].at < DoorStallWindowMs) {
            return false;
        }

        const window = samples.filter(sample => latest.at - sample.at <= DoorStallWindowMs).map(sample => sample.distCm);
        const nearest = Math.min(...window);
        const farthest = Math.max(...window);

        return farthest < this.learnedLimits.closedLimit - DoorEndMarginCm
            && farthest - nearest < DoorStallMaxTravelCm;
    }

    // The limit switch has just confirmed which end the door is at, so the TF-Luna
    // reading taken now is what that end really measures. Move the stored distance
    // part of the way toward it: one odd reading barely shifts it, and a few cycles
    // settle it on the door's true value.
    private async learnLimit(end: GarageDoorStatus): Promise<number | undefined> {
        try {
            await sleep(DoorSettleMs);

            const distCm = await this.getTFLunaMeasurement();
            if (distCm <= 0) {
                return undefined;
            }

            const key = end === GarageDoorStatus.Closed ? 'closedLimit' : 'openLimit';
            const previous = this.learnedLimits[key];
            // Kept unrounded so that small corrections still add up over several cycles
            const tuned = previous + DoorLimitLearningRate * (distCm - previous);

            const limits = {
                ...this.learnedLimits,
                [key]: tuned
            };
            if (limits.openLimit >= limits.closedLimit) {
                this.server.log.warn({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} ${end} reading ${distCm}cm would put the open distance at or beyond the closed distance, ignoring it`);

                return distCm;
            }

            this.learnedLimits = limits;

            this.server.log.info({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} ${end} at ${distCm}cm, ${key} ${previous.toFixed(1)} -> ${tuned.toFixed(1)}`);

            return distCm;
        }
        catch (ex) {
            this.server.log.warn({ tags: [ServiceName] }, `Garage door ${this.garageDoorId} could not read the ${end} distance: ${(ex as Error).message}`);

            return undefined;
        }
    }

    private async actuateGarageDoor(): Promise<void> {
        try {
            this.server.log.info({ tags: [ServiceName] }, `Activating GPIO pin ${this.garageDoorControllerConfig.actuatorPin} for garageDoorId ${this.garageDoorId}`);

            this.actuator.setValue(HighGpioState);
            await sleep(this.garageDoorControllerConfig.actuatorPulseDurationMs);
            this.actuator.setValue(LowGpioState);
        }
        catch (ex) {
            this.server.log.info({ tags: [ServiceName] }, `Error activating garage door button: ${(ex as Error).message}`);
        }
    }

    private portError(err: Error): void {
        this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Serialport Error: ${err.message}`);
    }

    private portOpen(): void {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Serialport open`);
    }

    private portClosed(): void {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Serialport closed`);
    }

    private tfLunaResponseParserHandler(data: ITFLunaResponse): void {
        const commandId = data?.commandId;
        if (commandId) {
            // Hand the response to every sendTFLunaCommand() call waiting on it
            const waiters = this.tfLunaResponseWaiters.get(commandId);
            if (waiters) {
                this.tfLunaResponseWaiters.delete(commandId);
                for (const waiter of waiters) {
                    waiter.resolve(data);
                }
            }

            switch (commandId) {
                case TFLunaRestoreDefaultSettingsCommand: {
                    this.tfLunaStatus.restoreDefaultSettingsStatus = (data as ITFLunaRestoreDefaultSettingsResponse).status;

                    this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Response: restore default settings: ${this.tfLunaStatus.restoreDefaultSettingsStatus}`);
                    break;
                }

                case TFLunaSaveCurrentSettingsCommand: {
                    this.tfLunaStatus.saveCurrentSettingsStatus = (data as ITFLunaSaveCurrentSettingsResponse).status;

                    this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Response: save current settings: ${this.tfLunaStatus.saveCurrentSettingsStatus}`);
                    break;
                }

                case TFLunaSoftResetCommand: {
                    this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Response: soft reset: ${(data as ITFLunaSoftResetResponse).status}`);
                    break;
                }

                case TFLunaSetBaudRateCommand: {
                    this.tfLunaStatus.baudRate = (data as ITFLunaBaudResponse).baudRate;

                    this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Response: current baudRate: ${this.tfLunaStatus.baudRate}`);
                    break;
                }

                case TFLunaSetSampleRateCommand: {
                    this.tfLunaStatus.sampleRate = (data as ITFLunaSampleRateResponse).sampleRate;

                    this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Response: set sample rate: ${this.tfLunaStatus.sampleRate}`);
                    break;
                }

                case TFLunaGetVersionCommand: {
                    this.tfLunaStatus.version = (data as ITFLunaVersionResponse).version;

                    this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Response: get current version: ${this.tfLunaStatus.version}`);
                    break;
                }

                case TFLunaMeasurementCommand: {
                    const tfLunaResponse = (data as ITFLunaMeasureResponse);
                    this.tfLunaStatus.measurement = tfLunaResponse.distCm;

                    this.motionModel.input([tfLunaResponse.seq, tfLunaResponse.distCm]);

                    if (this.activeObserveTargets[ObserveTarget.Measurements]) {
                        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Response: measurement: ${this.tfLunaStatus.measurement}, motion: ${this.motion}`);
                    }

                    break;
                }

                default: {
                    this.server.log.debug({ tags: [ServiceName] }, `${this.garageDoorId} Response: unknown response: ${commandId}`);
                    break;
                }
            }
        }
        else {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Response: received unknown response data...`);
        }
    }

    private async openPort(device: string, baudRate: number): Promise<SerialPort> {
        const serialPort = new SerialPort({
            path: device,
            baudRate,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            autoOpen: false
        });

        serialPort.on('error', this.portError.bind(this));
        serialPort.on('open', this.portOpen.bind(this));
        serialPort.on('close', this.portClosed.bind(this));

        this.tfLunaResponseParser = serialPort.pipe<TFLunaResponseParser>(new TFLunaResponseParser({
            garageDoorId: this.garageDoorId,
            objectMode: true,
            highWaterMark: 1000
        }));

        if (!this.tfLunaResponseParser) {
            throw new Error('Failed to create TFLunaResponseParser');
        }

        this.tfLunaResponseParser.on('data', this.tfLunaResponseParserHandler.bind(this));

        return new Promise<SerialPort>((resolve, reject) => {
            serialPort.open((err) => {
                if (err) {
                    return reject(err);
                }

                return resolve(serialPort);
            });
        });
    }

    // Each of these sends one command and waits for the sensor to acknowledge it. A
    // sensor that does not answer is logged and skipped, so a missing or faulty
    // TF-Luna never stops the door's GPIO control from coming up.

    // @ts-expect-error (future control method)
    private async restoreTFLunaSettings(): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Restore default settings`);

        try {
            await this.sendTFLunaCommand(TFLunaRestoreDefaultSettingsCommand, Buffer.from(TFLunaRestoreDefaultSettingsPrefix.concat([0x00])));
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Error during restoreTFLunaSettings: ${(ex as Error).message}`);
        }
    }

    private async saveTFLunaSettings(): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Save current settings`);

        try {
            await this.sendTFLunaCommand(TFLunaSaveCurrentSettingsCommand, Buffer.from(TFLunaSaveCurrentSettingsPrefix.concat([0x00])));
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Error during saveTFLunaSettings: ${(ex as Error).message}`);
        }
    }

    private async resetTFLuna(): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Soft reset`);

        try {
            await this.sendTFLunaCommand(TFLunaSoftResetCommand, Buffer.from(TFLunaSoftResetPrefix.concat([0x00])));
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Error during resetTFLuna: ${(ex as Error).message}`);
        }

        // The acknowledgement arrives before the reboot does. This wait is for the
        // sensor to come back, so it stays a fixed delay.
        await sleep(TFLunaResetSettleMs);
    }

    private async setTFLunaBaudRate(baudRate = 115_200): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Set baud rate request with value: ${baudRate}`);

        const data1 = (baudRate & 0xFF);
        const data2 = (baudRate & 0xFF_00) >> 8;
        const data3 = (baudRate & 0x00_FF_00_00) >> 16;
        const data4 = (baudRate & 0xFF_00_00_00) >> 24;

        try {
            await this.sendTFLunaCommand(TFLunaSetBaudRateCommand, Buffer.from(TFLunaSetBaudRatePrefix.concat([data1, data2, data3, data4, 0x00])));
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Error during setTFLunaBaudRate: ${(ex as Error).message}`);
        }
    }

    private async setTFLunaSampleRate(sampleRate: number): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Set sample rate request with value: ${sampleRate}`);

        try {
            await this.sendTFLunaCommand(TFLunaSetSampleRateCommand, Buffer.from(TFLunaSetSampleRatePrefix.concat([sampleRate, 0x00, 0x00])));
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Error during setTFLunaSampleRate: ${(ex as Error).message}`);
        }
    }

    private async getTFLunaVersion(): Promise<void> {
        this.server.log.info({ tags: [ServiceName] }, `${this.garageDoorId} Get version request`);

        try {
            await this.sendTFLunaCommand(TFLunaGetVersionCommand, Buffer.from(TFLunaGetVersionPrefix.concat([0x00])));
        }
        catch (ex) {
            this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Error during getTFLunaVersion: ${(ex as Error).message}`);
        }
    }

    // Writes a command and resolves with the sensor's response to it. The response
    // arrives later on the serial port and is matched by command id in
    // tfLunaResponseParserHandler. Rejects if the port is closed, the write fails, or
    // no response arrives in time - a caller is never left waiting forever.
    private async sendTFLunaCommand<T extends ITFLunaResponse = ITFLunaResponse>(commandId: number, writeData: Buffer, timeoutMs = TFLunaResponseTimeoutMs): Promise<T> {
        if (!this.serialPort?.isOpen) {
            throw new Error(`The TF-Luna serial port for garage door ${this.garageDoorId} is not open`);
        }

        const { promise, resolve, reject } = Promise.withResolvers<ITFLunaResponse>();
        const waiter: ITFLunaResponseWaiter = { resolve };
        const timer = setTimeout(() => {
            reject(new Error(`The TF-Luna for garage door ${this.garageDoorId} did not answer command 0x${commandId.toString(16)} within ${timeoutMs}ms`));
        }, timeoutMs);

        const waiters = this.tfLunaResponseWaiters.get(commandId) ?? [];
        this.tfLunaResponseWaiters.set(commandId, [...waiters, waiter]);

        try {
            // Awaited together so a timeout is caught even while the write is stalled
            const [, response] = await Promise.all([this.writeTFLunaCommand(writeData), promise]);

            return response as T;
        }
        finally {
            clearTimeout(timer);

            // Already removed if the response arrived; this covers timeout and write failure
            const remaining = (this.tfLunaResponseWaiters.get(commandId) ?? []).filter(item => item !== waiter);
            if (remaining.length > 0) {
                this.tfLunaResponseWaiters.set(commandId, remaining);
            }
            else {
                this.tfLunaResponseWaiters.delete(commandId);
            }
        }
    }

    private async writeTFLunaCommand(writeData: Buffer): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            const serialPort = this.serialPort;
            if (!serialPort) {
                return reject(new Error('The serial port has not been opened'));
            }

            serialPort.write(writeData, (writeError) => {
                if (writeError) {
                    this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Serial port write error: ${writeError.message}`);

                    return reject(writeError);
                }

                serialPort.drain((drainError) => {
                    if (drainError) {
                        this.server.log.error({ tags: [ServiceName] }, `${this.garageDoorId} Serial port drain error: ${drainError.message}`);

                        return reject(drainError);
                    }

                    return resolve();
                });
            });
        });
    }
}
