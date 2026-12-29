// Forwards catalogue requests to the admin service, for admins only. Only the listed paths and
// methods exist; anything else is a 404.
module.exports =
  ({ authorizeAdmin, adminProxy }) =>
  (req, res, next) => {
    const path = req.path;

    const root =
      /^\/api\/v1\/admin\/(stations|trains|routes|schedules|coach-types|compositions)\/?$/.exec(
        path,
      );
    const item =
      /^\/api\/v1\/admin\/(stations|trains|routes|schedules|coach-types|compositions)\/([a-f0-9-]{36})\/?$/i.exec(
        path,
      );
    const action =
      /^\/api\/v1\/admin\/(routes|schedules|coach-types|compositions)\/([a-f0-9-]{36})\/(publish|archive)\/?$/i.exec(
        path,
      );

    if (!(
      (root && ['GET', 'POST'].includes(req.method)) ||
      (item && ['GET', 'PATCH', 'DELETE'].includes(req.method)) ||
      (action && req.method === 'POST')
    )) {
      return next();
    }

    return authorizeAdmin(req, res, () => adminProxy.middleware(req, res));
  };
