import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, ChevronLeft, ChevronRight, RefreshCw, Search, Trash2 } from 'lucide-react';
import { api, query } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Button, EmptyState, ErrorNotice, Loading, Modal } from '../components/UI';
import { dateLabel } from '../lib/format';

// Lets admins search for users and delete them.
export default function AdminUsers() {
  const { user: currentUser } = useAuth();
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [role, setRole] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  // Loads one page of users.
  const load = useCallback(async () => {
    setError('');
    try {
      const data = await api(`/users?${query({ page, limit: 20, q: appliedSearch, role })}`);
      setResult(data);
    } catch (e) {
      setError(e.message);
    }
  }, [page, appliedSearch, role]);

  // Loads the list again when the page, search or role changes.
  useEffect(() => {
    load();
  }, [load]);

  // Deletes the chosen user and reloads the list.
  async function deleteUser() {
    if (!target) return;
    setDeleting(true);
    setError('');
    try {
      await api(`/users/${target.id}`, { method: 'DELETE' });
      setTarget(null);
      await load();
    } catch (e) {
      setError(e.message);
      setTarget(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="container page-main admin-users-page">
      <Link className="back-link" to="/admin">
        <ArrowLeft size={16} /> Back to Railway studio
      </Link>
      <div className="page-title page-title-actions">
        <div>
          <span className="eyebrow">ADMINISTRATION</span>
          <h1>
            Manage users<span className="brand-dot">.</span>
          </h1>
          <p>Search registered accounts, filter by role, and remove accounts when needed.</p>
        </div>
        <Button className="button-outline" onClick={load}>
          <RefreshCw size={16} /> Refresh
        </Button>
      </div>

      <form
        className="panel admin-users-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setAppliedSearch(search.trim());
        }}
      >
        <div className="input-icon">
          <Search size={16} />
          <input
            placeholder="Search by name or email"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <select
          aria-label="Filter by role"
          value={role}
          onChange={(e) => {
            setPage(1);
            setRole(e.target.value);
          }}
        >
          <option value="">All roles</option>
          <option value="USER">USER</option>
          <option value="ADMIN">ADMIN</option>
        </select>
        <Button type="submit">Search</Button>
      </form>

      <ErrorNotice>{error}</ErrorNotice>
      {!result && !error && <Loading>Loading users…</Loading>}
      {result && !result.data.length && (
        <EmptyState title="No matching users">
          Try a different search term or role filter.
        </EmptyState>
      )}
      {result && !!result.data.length && (
        <div className="panel admin-users-table-wrap">
          <table className="admin-users-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
                <th>Joined</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {result.data.map((item) => (
                <tr key={item.id}>
                  <td>
                    {item.firstName} {item.lastName}
                  </td>
                  <td>{item.email}</td>
                  <td>
                    <span className="subtle-tag">{item.role}</span>
                  </td>
                  <td>{dateLabel(item.createdAt, { year: 'numeric' })}</td>
                  <td className="admin-users-actions">
                    {item.id === currentUser.id ? (
                      <span className="small-muted">You</span>
                    ) : (
                      <Button
                        type="button"
                        className="button-danger"
                        onClick={() => setTarget(item)}
                      >
                        <Trash2 size={14} /> Delete
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {result && result.pagination.totalPages > 1 && (
        <div className="pagination">
          <Button
            className="button-outline"
            disabled={page === 1}
            onClick={() => setPage((p) => p - 1)}
          >
            <ChevronLeft size={16} /> Previous
          </Button>
          <span>
            Page {page} of {result.pagination.totalPages} ({result.pagination.total} users)
          </span>
          <Button
            className="button-outline"
            disabled={page >= result.pagination.totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next <ChevronRight size={16} />
          </Button>
        </div>
      )}

      {target && (
        <Modal title="Delete user account?" onClose={() => setTarget(null)}>
          <p>
            This permanently deletes <strong>{target.email}</strong> and revokes all of their active
            sessions. Their upcoming bookings are cancelled and paid ones are refunded.
          </p>
          <div className="account-form-actions">
            <Button className="button-danger" loading={deleting} onClick={deleteUser}>
              Delete user
            </Button>
            <Button
              type="button"
              className="button-outline"
              disabled={deleting}
              onClick={() => setTarget(null)}
            >
              Cancel
            </Button>
          </div>
        </Modal>
      )}
    </main>
  );
}
