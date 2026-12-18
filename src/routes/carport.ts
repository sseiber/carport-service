import {
    FastifyInstance,
    FastifyPluginAsync
} from 'fastify';
import fp from 'fastify-plugin';
import {
    IServiceReply,
    IServiceResponseSchema,
    IServiceErrorMessageSchema,
    IObserveRequest,
    IObserveRequestSchema,
    ICarportServiceRequest,
    ICarportServiceRequestSchema
} from '../models/index.js';
import { exMessage } from '../utils/index.js';
import { ServiceName as CarportServiceName } from '../services/carport.js';

const RouteName = 'carportRouter';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ICarportRouterOptions { }

const carportRouterPlugin: FastifyPluginAsync<ICarportRouterOptions> = async (server: FastifyInstance, options: ICarportRouterOptions): Promise<void> => {
    server.log.info({ tags: [RouteName] }, `registering...`);

    // This internal register provides a way to pass the 'prefix' option into a plugin wrapped route
    await server.register((serverRoute, _routeOptions, done) => {
        try {
            serverRoute.route<{ Body: IObserveRequest; Reply: IServiceReply }>({
                method: 'POST',
                url: '/observe',
                schema: {
                    body: IObserveRequestSchema,
                    response: {
                        201: IServiceResponseSchema,
                        '4xx': IServiceErrorMessageSchema,
                        '5xx': IServiceErrorMessageSchema
                    }
                },
                handler: async (request, response) => {
                    serverRoute.log.info({ tags: [RouteName] }, `${RouteName}: ${request.method} ${request.url}`);

                    // NOTE: parameter validation is done by the schema validation

                    const observeRequest = request.body;

                    let observeResponse;
                    try {
                        observeResponse = serverRoute.carportService.observe(observeRequest);
                    }
                    catch (ex) {
                        throw serverRoute.httpErrors.badRequest(exMessage(ex));
                    }

                    // The service catches hardware failures and reports them in its
                    // response; send those as a real 500 rather than inside a 201.
                    if (!observeResponse.succeeded) {
                        throw serverRoute.httpErrors.internalServerError(observeResponse.message);
                    }

                    return response.status(201).send(observeResponse);
                }
            });

            serverRoute.route<{ Body: ICarportServiceRequest; Reply: IServiceReply }>({
                method: 'POST',
                url: '/control',
                schema: {
                    body: ICarportServiceRequestSchema,
                    response: {
                        201: IServiceResponseSchema,
                        '4xx': IServiceErrorMessageSchema,
                        '5xx': IServiceErrorMessageSchema
                    }
                },
                handler: async (request, response) => {
                    serverRoute.log.info({ tags: [RouteName] }, `${RouteName}: ${request.method} ${request.url}`);

                    // NOTE: parameter validation is done by the schema validation

                    const controlRequest = request.body;

                    let controlResponse;
                    try {
                        controlResponse = await serverRoute.carportService.control(controlRequest);
                    }
                    catch (ex) {
                        throw serverRoute.httpErrors.badRequest(exMessage(ex));
                    }

                    // The service catches hardware failures (a TF-Luna that does not
                    // answer, a GPIO error) and reports them in its response; send
                    // those as a real 500 rather than inside a 201.
                    if (!controlResponse.succeeded) {
                        throw serverRoute.httpErrors.internalServerError(controlResponse.message);
                    }

                    return response.status(201).send(controlResponse);
                }
            });
        }
        catch (ex) {
            serverRoute.log.error({ tags: [RouteName] }, `registering routes failed: ${exMessage(ex)}`);

            throw new Error(`Failed to register ${RouteName} ${exMessage(ex)}`, { cause: ex });
        }

        return done();
    }, options);
};

export default fp(carportRouterPlugin, {
    fastify: '5.x',
    name: RouteName,
    dependencies: [
        CarportServiceName
    ]
});
