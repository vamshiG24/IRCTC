const { Router } = require('express');
const { createCatalogService, resources } = require('../services/catalog');

// Creates the same list, read, create, update, delete, publish and archive routes for every
// catalogue resource.
function adminRoutes(prisma) {
  const router = Router();
  const service = createCatalogService(prisma);

  // Builds the request handler for one operation on one resource.
  function handler(operation, resource) {
    return async (req, res, next) => {
      try {
        const identity = { ...req.auth, requestId: req.requestId };
        let result;
        if (operation === 'list') {
          result = await service.list(resource, req.query);
        } else if (operation === 'get') {
          result = await service.get(resource, req.params.id);
        } else if (operation === 'create') {
          result = await service.create(resource, req.body, identity);
        } else {
          result = await service.mutate(resource, req.params.id, req.body, identity, operation);
        }

        if (result.data?.revision) res.set('ETag', '"' + result.data.revision + '"');
        res.status(operation === 'create' ? 201 : 200).json(result);
      } catch (error) {
        next(error);
      }
    };
  }

  for (const [resource, cfg] of Object.entries(resources)) {
    router.get('/' + resource, handler('list', resource));
    router.post('/' + resource, handler('create', resource));
    router.get('/' + resource + '/:id', handler('get', resource));
    router.patch('/' + resource + '/:id', handler('update', resource));
    router.delete('/' + resource + '/:id', handler('delete', resource));
    if (cfg.versioned) {
      for (const operation of ['publish', 'archive']) {
        router.post('/' + resource + '/:id/' + operation, handler(operation, resource));
      }
    }
  }

  return router;
}

module.exports = adminRoutes;
