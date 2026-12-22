import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import { notificationService } from '@backstage/plugin-notifications-node';
import { Router, json } from 'express';

import { routeOrchestratorRequest } from './router';
import { OrchestrationService } from './service';
import { GitHubWorkflowDispatcher } from './dispatch';
import { GitHubActionsClient } from './github';
import { executeRequest } from './worker';
import {
  DatabaseOrchestrationStore,
  type MinimalKnex,
} from './store';

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

export const orchestratorPlugin = createBackendPlugin({
  pluginId: 'orchestrator',
  register(registration) {
    registration.registerInit({
      deps: {
        auth: coreServices.auth,
        catalog: catalogServiceRef,
        config: coreServices.rootConfig,
        database: coreServices.database,
        httpAuth: coreServices.httpAuth,
        httpRouter: coreServices.httpRouter,
        logger: coreServices.logger,
        notifications: notificationService,
        scheduler: coreServices.scheduler,
        userInfo: coreServices.userInfo,
      },
      async init({
        auth,
        catalog,
        config,
        database,
        httpAuth,
        httpRouter,
        logger,
        notifications,
        scheduler,
        userInfo,
      }) {
        const client = await database.getClient();
        const store = await DatabaseOrchestrationStore.create(
          client as unknown as MinimalKnex,
        );
        const credentials = await auth.getOwnServiceCredentials();
        // Best-effort: plugins initialise in parallel, so the catalog's API may
        // not be serving yet when the orchestrator starts. A transient failure
        // here must not crash the whole backend — degrade to empty maps and log.
        let entities: Awaited<ReturnType<typeof catalog.getEntities>> = {
          items: [],
        };
        try {
          entities = await catalog.getEntities(
            { filter: { kind: 'Resource', 'spec.type': 'phoenix-component' } },
            { credentials },
          );
        } catch (error) {
          logger.warn(
            `orchestrator: could not read the component catalog at startup ` +
              `(${error}); starting with empty dependency/approval maps`,
          );
        }
        const componentDependencies = Object.fromEntries(
          entities.items.flatMap(entity => {
            const component = entity.metadata.annotations?.['phoenix/module'];
            if (!component) return [];
            const dependsOn = Array.isArray(entity.spec?.dependsOn)
              ? entity.spec.dependsOn
                  .filter((value): value is string => typeof value === 'string')
                  .map(value => value.split('/').at(-1)?.replace(/^component-/, ''))
                  .filter((value): value is string => Boolean(value))
              : [];
            return [[component, dependsOn] as const];
          }),
        );
        const service = new OrchestrationService({
          store,
          componentDependencies,
          policy: {
            tierApprovalGroups: stringMap(
              config.getOptional('phoenix.orchestrator.approvals.tiers'),
            ),
            retentionApprovalGroup: config.getOptionalString(
              'phoenix.orchestrator.approvals.retentionGroup',
            ),
            componentApprovalGroups: Object.fromEntries(
              entities.items.flatMap(entity => {
                const component = entity.metadata.annotations?.['phoenix/module'];
                const group = entity.metadata.annotations?.[
                  'phoenix/deployment-approval-group'
                ];
                return component && group ? [[component, group]] : [];
              }),
            ),
          },
          async getGroupMembers(group) {
            const entity = await catalog.getEntityByRef(group, { credentials });
            const members = Array.isArray(entity?.spec?.members)
              ? entity.spec.members.filter(
                  (value): value is string => typeof value === 'string',
                )
              : [];
            return new Set(members);
          },
          async notify(notification) {
            await notifications.send({
              recipients: { type: 'entity', entityRef: notification.recipient },
              payload: {
                title: notification.title,
                description: notification.description,
                topic: 'phoenix-orchestrator',
                link: `/orchestrator?request=${notification.requestId}`,
              },
            });
          },
        });

        const mode = config.getOptionalString('phoenix.orchestrator.mode') ?? 'github';
        if (mode === 'github') {
          const token = config.getString('phoenix.orchestrator.github.token');
          const owner = config.getString('phoenix.orchestrator.github.owner');
          const dispatcher = new GitHubWorkflowDispatcher({
            client: new GitHubActionsClient({
              owner,
              repo: config.getString('phoenix.orchestrator.github.repo'),
              token,
            }),
            k8sClient: new GitHubActionsClient({
              owner,
              repo: config.getOptionalString('phoenix.orchestrator.github.k8sRepo') ?? 'phoenix-k8s',
              token,
            }),
          });
          await scheduler.scheduleTask({
            id: 'phoenix-orchestrator-executor',
            frequency: { seconds: 10 },
            timeout: { minutes: 55 },
            fn: async () => {
              const ready = (await service.list()).filter(request => request.status === 'ready');
              for (const request of ready) {
                await executeRequest({
                  service, dispatcher, requestId: request.id,
                  workerId: `backstage-${process.pid}`,
                });
              }
            },
          });
        } else {
          logger.warn('Phoenix orchestrator is in floci mode; use the local Floci worker adapter');
        }

        const router = Router();
        router.use(json({ limit: '256kb' }));
        router.use(async (request, response) => {
          const requestCredentials = await httpAuth.credentials(request, {
            allow: ['user'],
          });
          const identity = await userInfo.getUserInfo(requestCredentials);
          const result = await routeOrchestratorRequest(service, {
            method: request.method,
            path: request.path,
            identity: identity.userEntityRef,
            body: request.body,
          });
          response.status(result.status).json(result.body);
        });
        httpRouter.use(router);
        logger.info('Phoenix orchestrator backend initialized');
      },
    });
  },
});

export default orchestratorPlugin;
