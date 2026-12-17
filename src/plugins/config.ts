import {
    envSchema,
    JSONSchemaType
} from 'env-schema';
import {
    FastifyInstance,
    FastifyPluginAsync
} from 'fastify';
import fp from 'fastify-plugin';
import nodePath from 'node:path';
import { getDirname, exMessage } from '../utils/index.js';
import { IGarageDoorControllerConfig } from '../models/index.js';

export const PluginName = 'config';

// Everything the service needs is an environment variable, delivered by the stack's
// .env in deployment and by configs/${NODE_ENV}.env in local development. The door
// settings used to live in a garageDoorControllerConfig.json that had to be copied
// onto the device by hand; as variables they deploy with the stack and cannot drift.
//
// Pins, serial port and distance limits are per door because they follow the wiring
// and the physical install. The rest is shared by all doors.
interface ICarportServiceEnv {
    LOG_LEVEL: string;
    PORT: string;

    DOOR1_ACTUATOR_PIN: number;
    DOOR1_DOWN_PIN: number;
    DOOR1_UP_PIN: number;
    DOOR1_SERIAL: string;
    DOOR1_CLOSED_LIMIT: number;
    DOOR1_OPEN_LIMIT: number;

    DOOR2_ACTUATOR_PIN: number;
    DOOR2_DOWN_PIN: number;
    DOOR2_UP_PIN: number;
    DOOR2_SERIAL: string;
    DOOR2_CLOSED_LIMIT: number;
    DOOR2_OPEN_LIMIT: number;

    DOOR3_ACTUATOR_PIN: number;
    DOOR3_DOWN_PIN: number;
    DOOR3_UP_PIN: number;
    DOOR3_SERIAL: string;
    DOOR3_CLOSED_LIMIT: number;
    DOOR3_OPEN_LIMIT: number;

    ACTUATOR_PULSE_MS: number;
    DOOR_TRAVEL_TIMEOUT_SEC: number;
    MOTION_MAX_SLOPE: number;
    MOTION_JITTER_SLOPE: number;
    TFLUNA_BAUD_RATE: number;
    TFLUNA_SAMPLE_RATE: number;
}

interface ICarportConfig {
    env: ICarportServiceEnv;
    controllerConfigs: IGarageDoorControllerConfig[];
}

const DoorNumbers = [1, 2, 3] as const;

const text = (defaultValue: string) => ({ type: 'string' as const, default: defaultValue });
const integer = (defaultValue: number) => ({ type: 'integer' as const, default: defaultValue, minimum: 0 });
const decimal = (defaultValue: number) => ({ type: 'number' as const, default: defaultValue, minimum: 0 });

// env-schema coerces the string values from the environment to these types
const configSchema: JSONSchemaType<ICarportServiceEnv> = {
    type: 'object',
    properties: {
        LOG_LEVEL: text('debug'),
        PORT: text('9092'),

        DOOR1_ACTUATOR_PIN: integer(16),
        DOOR1_DOWN_PIN: integer(6),
        DOOR1_UP_PIN: integer(3),
        DOOR1_SERIAL: text('/dev/ttyAMA0'),
        DOOR1_CLOSED_LIMIT: integer(328),
        DOOR1_OPEN_LIMIT: integer(85),

        DOOR2_ACTUATOR_PIN: integer(18),
        DOOR2_DOWN_PIN: integer(7),
        DOOR2_UP_PIN: integer(4),
        DOOR2_SERIAL: text('/dev/ttyAMA4'),
        DOOR2_CLOSED_LIMIT: integer(328),
        DOOR2_OPEN_LIMIT: integer(85),

        DOOR3_ACTUATOR_PIN: integer(19),
        DOOR3_DOWN_PIN: integer(2),
        DOOR3_UP_PIN: integer(5),
        DOOR3_SERIAL: text('/dev/ttyAMA5'),
        DOOR3_CLOSED_LIMIT: integer(328),
        DOOR3_OPEN_LIMIT: integer(85),

        ACTUATOR_PULSE_MS: integer(300),
        DOOR_TRAVEL_TIMEOUT_SEC: integer(30),
        MOTION_MAX_SLOPE: decimal(25),
        MOTION_JITTER_SLOPE: decimal(0.4),
        TFLUNA_BAUD_RATE: integer(115_200),
        TFLUNA_SAMPLE_RATE: integer(2)
    },
    required: [
        'LOG_LEVEL',
        'PORT',
        'DOOR1_ACTUATOR_PIN',
        'DOOR1_DOWN_PIN',
        'DOOR1_UP_PIN',
        'DOOR1_SERIAL',
        'DOOR1_CLOSED_LIMIT',
        'DOOR1_OPEN_LIMIT',
        'DOOR2_ACTUATOR_PIN',
        'DOOR2_DOWN_PIN',
        'DOOR2_UP_PIN',
        'DOOR2_SERIAL',
        'DOOR2_CLOSED_LIMIT',
        'DOOR2_OPEN_LIMIT',
        'DOOR3_ACTUATOR_PIN',
        'DOOR3_DOWN_PIN',
        'DOOR3_UP_PIN',
        'DOOR3_SERIAL',
        'DOOR3_CLOSED_LIMIT',
        'DOOR3_OPEN_LIMIT',
        'ACTUATOR_PULSE_MS',
        'DOOR_TRAVEL_TIMEOUT_SEC',
        'MOTION_MAX_SLOPE',
        'MOTION_JITTER_SLOPE',
        'TFLUNA_BAUD_RATE',
        'TFLUNA_SAMPLE_RATE'
    ]
};

const buildControllerConfigs = (env: ICarportServiceEnv): IGarageDoorControllerConfig[] => {
    return DoorNumbers.map((door): IGarageDoorControllerConfig => ({
        actuatorPin: env[`DOOR${door}_ACTUATOR_PIN`],
        downStatePin: env[`DOOR${door}_DOWN_PIN`],
        upStatePin: env[`DOOR${door}_UP_PIN`],
        actuatorPulseDurationMs: env.ACTUATOR_PULSE_MS,
        doorTravelTimeoutSec: env.DOOR_TRAVEL_TIMEOUT_SEC,
        motionModelConfig: {
            maxSlope: env.MOTION_MAX_SLOPE,
            jitterSlope: env.MOTION_JITTER_SLOPE
        },
        tfLunaConfig: {
            closedLimit: env[`DOOR${door}_CLOSED_LIMIT`],
            openLimit: env[`DOOR${door}_OPEN_LIMIT`],
            serialPort: env[`DOOR${door}_SERIAL`],
            baudRate: env.TFLUNA_BAUD_RATE,
            sampleRate: env.TFLUNA_SAMPLE_RATE,
            serialParseLog: false
        }
    }));
};

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface IConfigPluginOptions { }

// eslint-disable-next-line @typescript-eslint/require-await
const configPlugin: FastifyPluginAsync<IConfigPluginOptions> = async (server: FastifyInstance, _options: IConfigPluginOptions): Promise<void> => {
    server.log.info({ tags: [PluginName] }, `Registering...`);

    try {
        const envConfig = envSchema<ICarportServiceEnv>({
            schema: configSchema,
            data: process.env,
            dotenv: {
                path: nodePath.resolve(getDirname(import.meta.url), `../../configs/${process.env.NODE_ENV}.env`)
            }
        });

        for (const [key, value] of Object.entries(envConfig)) {
            if (value === undefined || value === '') {
                throw new Error(`envConfig missing required value for: ${key}`);
            }
        }

        const controllerConfigs = buildControllerConfigs(envConfig);

        const pins = controllerConfigs.flatMap(config => [config.actuatorPin, config.downStatePin, config.upStatePin]);
        if (new Set(pins).size !== pins.length) {
            throw new Error(`envConfig assigns the same GPIO pin more than once: ${pins.join(', ')}`);
        }

        server.decorate(PluginName, {
            env: envConfig,
            controllerConfigs
        });
    }
    catch (ex) {
        server.log.error({ tags: [PluginName] }, `registering failed: ${exMessage(ex)}`);

        throw ex;
    }
};

declare module 'fastify' {
    interface FastifyInstance {
        [PluginName]: ICarportConfig;
    }
}

export default fp(configPlugin, {
    fastify: '5.x',
    name: PluginName
});
