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
import fse from 'fs-extra';
import { getDirname, exMessage } from '../utils/index.js';
import { IGarageDoorControllerConfig } from '../models/index.js';

export const PluginName = 'config';

interface ICarportServiceEnv {
    LOG_LEVEL: string;
    PORT: string;
    carportServiceStorage: string;
}

interface ICarportConfig {
    env: ICarportServiceEnv;
    controllerConfigs: IGarageDoorControllerConfig[];
}

const configSchema: JSONSchemaType<ICarportServiceEnv> = {
    type: 'object',
    properties: {
        LOG_LEVEL: {
            type: 'string',
            default: 'debug'
        },
        PORT: {
            type: 'string',
            default: '9092'
        },
        carportServiceStorage: {
            type: 'string',
            default: '/rpi-gd/data'
        }
    },
    required: [
        'LOG_LEVEL',
        'PORT',
        'carportServiceStorage'
    ]
};

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface IConfigPluginOptions { }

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
            if (!value) {
                throw new Error(`envConfig missing required value for: ${key}`);
            }
        }

        const garageDoorControllerConfig: IGarageDoorControllerConfig[] = await fse.readJson(nodePath.resolve(envConfig.carportServiceStorage, 'garageDoorControllerConfig.json')) as IGarageDoorControllerConfig[];
        if (!Array.isArray(garageDoorControllerConfig)) {
            throw new TypeError('Error: Invalid Carport garage door configuration detected');
        }

        server.decorate(PluginName, {
            env: envConfig,
            controllerConfigs: garageDoorControllerConfig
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
