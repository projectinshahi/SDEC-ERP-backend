import { Router } from 'express';
import { 
  getProjects, 
  createProject, 
  getProjectById, 
  updateProject, 
  archiveProject, 
  restoreProject,
  deleteProject,
  getProjectMembers,
  getProjectsReport,
  updateProjectStatus,
  addProjectMember,
  updateProjectMemberRole,
  removeProjectMember,
  getProjectBoards,
  getProjectTasks,
  getProjectBugs,
  getProjectAnalytics,
  getProjectActivities,
  importProjectBacklog,
  getProjectSprintAnalytics,
  getGlobalAnalytics,
  getDeveloperPerformance,
  bulkUpdateProjectMembers
} from '../controllers/project.controller.js';

import { authenticate, checkProjectRole, checkPermission, checkAnyPermission } from '../middleware/auth.middleware.js';
import { 
  getDocuments, 
  uploadDocument, 
  updateDocument, 
  deleteDocument,
  downloadDocument,
  uploadMiddleware 
} from '../controllers/project_documents.controller.js';

const router = Router();

// Authenticate-only ON PURPOSE (no project.view gate): getProjects is already
// membership-scoped — non-admins only receive projects they are a member of
// (project.controller.ts), so this is not an org-wide leak. The Projects *page*
// is independently gated on project.view by the frontend route guard, while
// secondary consumers (Meetings / Tickets project dropdowns) legitimately need
// this list without holding project.view. Gating it here would 403 those flows.
router.get('/', authenticate, getProjects);

// Global Analytics (must be before /:id routes). Authenticate-only: it powers the
// always-visible Development dashboard home and is membership-scoped per caller.
// Dashboard Home metrics. Each metric group is also gated inside the controller
// (projects → project.view, tasks → task.read, bugs → bugs.read).
router.get('/global/analytics', checkAnyPermission(['project.view', 'task.read', 'bugs.read']), getGlobalAnalytics);
// Projects Overview report (must be before /:id). Same visibility scope as GET /.
router.get('/report', checkPermission('project.view'), getProjectsReport);
router.get('/global/developer-performance', authenticate, checkPermission('project.developer_performance'), getDeveloperPerformance);

// Only global Admins can create projects, which is enforced in createProject
router.post('/', authenticate, checkPermission('project.create'), createProject);
router.get('/:id', authenticate, getProjectById);

// Project Settings / Details
router.put('/:id', checkPermission('project.edit'), checkProjectRole(['admin', 'editor']), updateProject);
// Status-only change (drag-and-drop / status dropdown) — exactly the same guards as PUT /:id.
router.patch('/:id/status', checkPermission('project.edit'), checkProjectRole(['admin', 'editor']), updateProjectStatus);
router.patch('/:id/archive', checkPermission('project.delete'), checkProjectRole(['admin']), archiveProject);
router.patch('/:id/restore', checkPermission('project.delete'), checkProjectRole(['admin']), restoreProject);
router.delete('/:id', checkPermission('project.delete'), checkProjectRole(['admin']), deleteProject);

// Backlog Import
router.post('/:id/import', checkPermission('project.edit'), checkProjectRole(['admin', 'editor']), importProjectBacklog);

// Member Management Routes
router.get('/:id/members', checkProjectRole(['admin', 'editor', 'viewer']), getProjectMembers);
router.post('/:id/members', checkPermission('project.manage_members'), checkProjectRole(['admin']), addProjectMember);
router.put('/:id/members/bulk', checkPermission('project.manage_members'), checkProjectRole(['admin']), bulkUpdateProjectMembers);
router.put('/:id/members/:memberId', checkPermission('project.manage_members'), checkProjectRole(['admin']), updateProjectMemberRole);
router.delete('/:id/members/:memberId', checkPermission('project.manage_members'), checkProjectRole(['admin']), removeProjectMember);

// Scoped Data Routes (Accessible by any member)
router.get('/:id/boards', checkPermission('project.view'), checkProjectRole(['admin', 'editor', 'viewer']), getProjectBoards);
router.get('/:id/tasks', checkPermission('project.view'), checkProjectRole(['admin', 'editor', 'viewer']), getProjectTasks);
router.get('/:id/bugs', checkPermission('project.view'), checkProjectRole(['admin', 'editor', 'viewer']), getProjectBugs);
router.get('/:id/analytics', checkPermission('project.view'), checkProjectRole(['admin', 'editor', 'viewer']), getProjectAnalytics);
router.get('/:id/activities', checkPermission('project.view'), checkProjectRole(['admin', 'editor', 'viewer']), getProjectActivities);
router.get('/:id/sprint-analytics', checkPermission('project.analytics'), checkProjectRole(['admin', 'editor', 'viewer']), getProjectSprintAnalytics);

// Project Documents Routes
router.get('/:id/documents', checkPermission('project.view'), checkProjectRole(['admin', 'editor', 'viewer']), getDocuments);
router.post('/:id/documents', checkPermission('project.edit'), checkProjectRole(['admin', 'editor']), uploadMiddleware.single('file'), uploadDocument);
router.put('/:id/documents/:documentId', checkPermission('project.edit'), checkProjectRole(['admin', 'editor']), updateDocument);
router.delete('/:id/documents/:documentId', checkPermission('project.edit'), checkProjectRole(['admin', 'editor']), deleteDocument);
router.get('/:id/documents/:documentId/download', checkPermission('project.view'), checkProjectRole(['admin', 'editor', 'viewer']), downloadDocument);

export default router;
