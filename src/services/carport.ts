import {
    FastifyInstance,
    FastifyPluginAsync
} from 'fastify';
import fp from 'fastify-plugin';
import {
    ICarportServiceRequest,
    IObserveRequest,
    GarageDoorAction,
    GarageDoorId1,
    GarageDoorStatus,
    IServiceResponse
} from '../models/index.js';
import { exMessage } from '../utils/index.js';
import { GarageDoorController, GarageDoorMoveResult } from './garageDoorController.js';
import { PluginName as ConfigPluginName } from '../plugins/config.js';

export const ServiceName = 'carportService';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ICarportServicePluginOptions { }

const carportServicePlugin: FastifyPluginAsync<ICarportServicePluginOptions> = async (server: FastifyInstance, _options: ICarportServicePluginOptions): Promise<void> => {
    server.log.info({ tags: [ServiceName] }, `Registering...`);

    try {
        const carportService = await CarportService.createCarportService(server);

        server.decorate(ServiceName, carportService);
    }
    catch (ex) {
        server.log.error({ tags: [ServiceName] }, `registering failed: ${exMessage(ex)}`);

        throw ex;
    }
};

class CarportService {
    public static async createCarportService(server: FastifyInstance): Promise<CarportService> {
        server.log.info({ tags: [ServiceName] }, `initializeGarageDoorControllers`);

        const garageDoorControllers: GarageDoorController[] = [];

        try {
            const garageDoorControllerConfigs = server.config.controllerConfigs;

            server.log.info({ tags: [ServiceName] }, `Garage controller configuration:\n${JSON.stringify(garageDoorControllerConfigs)}\n`);

            server.log.info({ tags: [ServiceName] }, `Creating garage controllers`);

            let garageDoorId = GarageDoorId1;
            for (const garageDoorControllerConfig of garageDoorControllerConfigs) {
                garageDoorControllers.push(GarageDoorController.createGarageDoorController(server, garageDoorId++, garageDoorControllerConfig));
            }

            // Each door has its own serial port and sensor, so bring them up together.
            // Most of a door's start-up is waiting for its TF-Luna to reboot. init()
            // logs and absorbs its own failures, so one bad sensor does not stop the rest.
            await Promise.all(garageDoorControllers.map(async garageDoorController => garageDoorController.init()));

            return new CarportService(server, garageDoorControllers);
        }
        catch (ex) {
            server.log.error({ tags: [ServiceName] }, `An error occurred in initializeGarageDoorControllers: ${exMessage(ex)}`);

            throw ex;
        }
    }

    private server: FastifyInstance;
    private garageDoorControllers: GarageDoorController[];

    constructor(server: FastifyInstance, garageDoorControllers: GarageDoorController[]) {
        this.server = server;
        this.garageDoorControllers = garageDoorControllers;
    }

    public observe(observeRequest: IObserveRequest): IServiceResponse {
        this.validateGarageDoorId(observeRequest.garageDoorId);

        const response: IServiceResponse = {
            succeeded: true,
            statusCode: 201,
            message: 'The request succeeded'
        };

        this.server.log.info({ tags: [ServiceName] }, `Carport request for garageDoorId ${observeRequest.garageDoorId}, targets:\n${JSON.stringify(observeRequest.observeTargets, null, 4)})}`);

        try {
            response.succeeded = this.garageDoorControllers[observeRequest.garageDoorId].observe(observeRequest.observeTargets);
            response.message = `Carport request for garageDoorId ${observeRequest.garageDoorId} was processed.`;

            this.server.log.info({ tags: [ServiceName] }, response.message);
        }
        catch (ex) {
            response.succeeded = false;
            response.statusCode = 500;
            response.message = `Carport request for garageDoorId ${observeRequest.garageDoorId} failed with exception: ${exMessage(ex)}`;

            this.server.log.error({ tags: [ServiceName] }, response.message);
        }

        return response;
    }

    public async control(controlRequest: ICarportServiceRequest): Promise<IServiceResponse> {
        this.validateGarageDoorId(controlRequest.garageDoorId);

        const response: IServiceResponse = {
            succeeded: true,
            statusCode: 201,
            message: 'The request succeeded',
            data: {
                status: GarageDoorStatus.Unknown
            }
        };

        this.server.log.info({ tags: [ServiceName] }, `Carport request for garageDoorId ${controlRequest.garageDoorId}, action ${controlRequest.action} was received`);

        try {
            let message;
            let status = GarageDoorStatus.Unknown;
            let distance: number | undefined;
            let details: Record<string, unknown> = {};

            switch (controlRequest.action) {
                case GarageDoorAction.Actuate: {
                    status = await this.garageDoorControllers[controlRequest.garageDoorId].actuate();
                    break;
                }

                case GarageDoorAction.Open:
                case GarageDoorAction.Close: {
                    const garageDoorController = this.garageDoorControllers[controlRequest.garageDoorId];
                    const move = controlRequest.action === GarageDoorAction.Open
                        ? await garageDoorController.open()
                        : await garageDoorController.close();

                    status = move.status;
                    distance = move.distance;
                    details = {
                        result: move.result,
                        ...(move.pulses === undefined ? {} : { pulses: move.pulses }),
                        ...(move.travelTimeMs === undefined ? {} : { travelTimeMs: move.travelTimeMs }),
                        limits: garageDoorController.limits
                    };
                    message = `Carport request for garageDoorId ${controlRequest.garageDoorId}, action ${controlRequest.action} ended with result ${move.result}, status ${status}`;
                    if (move.result === GarageDoorMoveResult.Reversed) {
                        message += ' - the door turned back by itself, which is what the opener does when its safety beam is broken or it meets an obstruction. Nothing more was pulsed.';
                    }
                    break;
                }

                case GarageDoorAction.Check: {
                    status = this.garageDoorControllers[controlRequest.garageDoorId].check();
                    break;
                }

                case GarageDoorAction.StartMeasurement: {
                    await this.garageDoorControllers[controlRequest.garageDoorId].startTFLunaMeasurement();
                    response.message = `Garage door distance measurement started...`;
                    break;
                }

                case GarageDoorAction.StopMeasurement: {
                    await this.garageDoorControllers[controlRequest.garageDoorId].stopTFLunaMeasurement();
                    response.message = `Garage door distance measurement stopped`;
                    break;
                }

                case GarageDoorAction.GetMeasurement: {
                    distance = await this.garageDoorControllers[controlRequest.garageDoorId].getTFLunaMeasurement();
                    status = this.garageDoorControllers[controlRequest.garageDoorId].check();
                    details = {
                        limits: this.garageDoorControllers[controlRequest.garageDoorId].limits
                    };
                    message = `Carport request for garageDoorId ${controlRequest.garageDoorId}, action ${controlRequest.action} was processed with distance ${distance}cm, status ${status}`;
                    break;
                }

                default: {
                    message = `Carport request for garageDoorId ${controlRequest.garageDoorId}, action ${String(controlRequest.action)} is not recognized`;
                    break;
                }
            }

            response.message = message ?? `Carport request for garageDoorId ${controlRequest.garageDoorId}, action ${controlRequest.action} was processed with status ${status}`;
            response.data = {
                status,
                ...(distance === undefined ? {} : { distance }),
                ...details
            };

            this.server.log.info({ tags: [ServiceName] }, response.message);
        }
        catch (ex) {
            response.succeeded = false;
            response.statusCode = 500;
            response.message = `Carport request for garageDoorId ${controlRequest.garageDoorId}, action ${controlRequest.action} failed with exception: ${exMessage(ex)}`;

            this.server.log.error({ tags: [ServiceName] }, response.message);
        }

        return response;
    }

    // The request schema only says garageDoorId is a number. Which numbers are valid
    // depends on how many doors are configured, so check it here. Thrown outside the
    // callers' try blocks on purpose: the route turns it into a 400, where a caught
    // error would become a 201 carrying a 500 in its body.
    private validateGarageDoorId(garageDoorId: number): void {
        if (!Number.isSafeInteger(garageDoorId) || garageDoorId < 0 || garageDoorId >= this.garageDoorControllers.length) {
            throw new RangeError(`garageDoorId must be an integer from 0 to ${this.garageDoorControllers.length - 1}, received ${garageDoorId}`);
        }
    }
}

declare module 'fastify' {
    interface FastifyInstance {
        [ServiceName]: CarportService;
    }
}

export default fp(carportServicePlugin, {
    fastify: '5.x',
    name: ServiceName,
    dependencies: [
        ConfigPluginName
    ]
});
