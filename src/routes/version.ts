import {
    FastifyInstance,
    FastifyPluginCallback,
    HookHandlerDoneFunction
} from 'fastify';
import fp from 'fastify-plugin';
import { exMessage, pjson } from '../utils/index.js';

const RouteName = 'appVersionRouter';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface IAppVersionRouterPluginOptions { }

interface IPackageInfo {
    name?: string;
    version?: string;
}

// Reports which build is running, so a deploy can be confirmed from outside the
// device. Unprefixed like /health: wrapped in fp(), so the autoload prefix is dropped.
const appVersionRouterPlugin: FastifyPluginCallback<IAppVersionRouterPluginOptions> = (serverRoute: FastifyInstance, _options: IAppVersionRouterPluginOptions, done: HookHandlerDoneFunction): void => {
    serverRoute.log.info({ tags: [RouteName] }, `registering...`);

    try {
        // package.json ships in the image next to dist, read it once at startup
        const packageInfo = pjson() as IPackageInfo;
        const versionInfo = {
            name: packageInfo.name ?? 'unknown',
            version: packageInfo.version ?? 'unknown'
        };

        serverRoute.get('/version', async (_request, response) => {
            return response.status(200).send(versionInfo);
        });
    }
    catch (ex) {
        serverRoute.log.error({ tags: [RouteName] }, `registering routes failed: ${exMessage(ex)}`);

        return done(ex as Error);
    }

    return done();
};

export default fp(appVersionRouterPlugin, {
    fastify: '5.x',
    name: RouteName,
    dependencies: []
});
