// Forwards seat requests. Anyone may look at availability, but only admins may cancel a train run.
module.exports =
  ({ authorizeAdmin, inventoryProxy }) =>
  (req, res, next) => {
    if (
      req.method === 'GET' &&
      (/^\/api\/v1\/inventory\/(availability|seat-map)\/?$/.test(req.path) ||
        /^\/api\/v1\/inventory\/runs\/[a-f0-9-]{36}(\/availability)?\/?$/i.test(req.path))
    ) {
      return inventoryProxy.middleware(req, res);
    }

    if (
      req.method === 'POST' &&
      /^\/api\/v1\/inventory\/runs\/[a-f0-9-]{36}\/cancel\/?$/i.test(req.path)
    ) {
      return authorizeAdmin(req, res, () => inventoryProxy.middleware(req, res));
    }

    return next();
  };
