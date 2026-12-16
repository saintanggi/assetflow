import { lazy, Suspense } from "react";
import { createBrowserRouter, Navigate } from "react-router-dom";
import { AppLayout } from "../layouts/AppLayout";
import { PublicLayout } from "../layouts/PublicLayout";
import { RequireAuth, RequirePermission, RequireSuperAdmin } from "./guards";
import { ForbiddenPage } from "../pages/ForbiddenPage";
import { NotFoundPage } from "../pages/NotFoundPage";

/**
 * Fallback saat chunk halaman sedang diunduh — spinner yang sama dengan
 * layar muat auth (guards.tsx). Display-only: tidak mengubah desain halaman.
 */
function RouteLoading() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center">
      <div className="flex flex-col items-center gap-3">
        <div className="h-8 w-8 animate-spin rounded-full border-[3px] border-ink-200 border-t-brand-600" />
        <p className="text-sm text-ink-500">Memuat halaman…</p>
      </div>
    </div>
  );
}

// Semua halaman dimuat malas (React.lazy) per route — chunk halaman hanya
// diunduh saat route itu dibuka, bukan saat aplikasi pertama dimuat.
// ForbiddenPage/NotFoundPage sengaja tetap statis: halaman error harus
// tetap tampil walau chunk halaman gagal dimuat.
const LandingPage = lazy(() =>
  import("../pages/LandingPage").then((m) => ({ default: m.LandingPage })),
);
const LoginPage = lazy(() =>
  import("../pages/LoginPage").then((m) => ({ default: m.LoginPage })),
);
const ForgotPasswordPage = lazy(() =>
  import("../pages/ForgotPasswordPage").then((m) => ({ default: m.ForgotPasswordPage })),
);
const ResetPasswordPage = lazy(() =>
  import("../pages/ResetPasswordPage").then((m) => ({ default: m.ResetPasswordPage })),
);
const PublicDashboardPage = lazy(() =>
  import("../pages/PublicDashboardPage").then((m) => ({ default: m.PublicDashboardPage })),
);
const PublicAssetDetailPage = lazy(() =>
  import("../pages/PublicAssetDetailPage").then((m) => ({ default: m.PublicAssetDetailPage })),
);
const DashboardPage = lazy(() =>
  import("../pages/DashboardPage").then((m) => ({ default: m.DashboardPage })),
);
const GudangDigitalPage = lazy(() =>
  import("../pages/GudangDigitalPage").then((m) => ({ default: m.GudangDigitalPage })),
);
const SuperAdminDashboardPage = lazy(() =>
  import("../pages/SuperAdminDashboardPage").then((m) => ({ default: m.SuperAdminDashboardPage })),
);
const AssetListPage = lazy(() =>
  import("../pages/AssetListPage").then((m) => ({ default: m.AssetListPage })),
);
const AssetDetailPage = lazy(() =>
  import("../pages/AssetDetailPage").then((m) => ({ default: m.AssetDetailPage })),
);
const AssetFormPage = lazy(() =>
  import("../pages/AssetFormPage").then((m) => ({ default: m.AssetFormPage })),
);
const InventoryListPage = lazy(() =>
  import("../pages/InventoryListPage").then((m) => ({ default: m.InventoryListPage })),
);
const InventoryDetailPage = lazy(() =>
  import("../pages/InventoryDetailPage").then((m) => ({ default: m.InventoryDetailPage })),
);
const ReceivePage = lazy(() =>
  import("../pages/ReceivePage").then((m) => ({ default: m.ReceivePage })),
);
const IssuePage = lazy(() =>
  import("../pages/IssuePage").then((m) => ({ default: m.IssuePage })),
);
const TransferPage = lazy(() =>
  import("../pages/TransferPage").then((m) => ({ default: m.TransferPage })),
);
const StockOpnamePage = lazy(() =>
  import("../pages/StockOpnamePage").then((m) => ({ default: m.StockOpnamePage })),
);
const TransactionHistoryPage = lazy(() =>
  import("../pages/TransactionHistoryPage").then((m) => ({ default: m.TransactionHistoryPage })),
);
const TransactionLogPage = lazy(() =>
  import("../pages/TransactionLogPage").then((m) => ({ default: m.TransactionLogPage })),
);
const LacakBarcodePage = lazy(() =>
  import("../pages/LacakBarcodePage").then((m) => ({ default: m.LacakBarcodePage })),
);
const DaftarBarcodePage = lazy(() =>
  import("../pages/DaftarBarcodePage").then((m) => ({ default: m.DaftarBarcodePage })),
);
const StokKondisiPage = lazy(() =>
  import("../pages/StokKondisiPage").then((m) => ({ default: m.StokKondisiPage })),
);
const KartuStokPage = lazy(() =>
  import("../pages/KartuStokPage").then((m) => ({ default: m.KartuStokPage })),
);
const LiveStockPage = lazy(() =>
  import("../pages/LiveStockPage").then((m) => ({ default: m.LiveStockPage })),
);
const StockAlertsPage = lazy(() =>
  import("../pages/StockAlertsPage").then((m) => ({ default: m.StockAlertsPage })),
);
const EmptyStockPage = lazy(() =>
  import("../pages/EmptyStockPage").then((m) => ({ default: m.EmptyStockPage })),
);
const NegativeStockPage = lazy(() =>
  import("../pages/NegativeStockPage").then((m) => ({ default: m.NegativeStockPage })),
);
const DeadStockPage = lazy(() =>
  import("../pages/DeadStockPage").then((m) => ({ default: m.DeadStockPage })),
);
const RequestListPage = lazy(() =>
  import("../pages/RequestListPage").then((m) => ({ default: m.RequestListPage })),
);
const UserManagementPage = lazy(() =>
  import("../pages/UserManagementPage").then((m) => ({ default: m.UserManagementPage })),
);
const RequestFormPage = lazy(() =>
  import("../pages/RequestFormPage").then((m) => ({ default: m.RequestFormPage })),
);
const RequestDetailPage = lazy(() =>
  import("../pages/RequestDetailPage").then((m) => ({ default: m.RequestDetailPage })),
);
const PurchaseOrderListPage = lazy(() =>
  import("../pages/PurchaseOrderListPage").then((m) => ({ default: m.PurchaseOrderListPage })),
);
const PurchaseOrderFormPage = lazy(() =>
  import("../pages/PurchaseOrderFormPage").then((m) => ({ default: m.PurchaseOrderFormPage })),
);
const PurchaseOrderDetailPage = lazy(() =>
  import("../pages/PurchaseOrderDetailPage").then((m) => ({ default: m.PurchaseOrderDetailPage })),
);
const PendingPartialPage = lazy(() =>
  import("../pages/PendingPartialPage").then((m) => ({ default: m.PendingPartialPage })),
);
const RequestUploadPage = lazy(() =>
  import("../pages/RequestUploadPage").then((m) => ({ default: m.RequestUploadPage })),
);
const ScannerPage = lazy(() =>
  import("../pages/ScannerPage").then((m) => ({ default: m.ScannerPage })),
);
const LabelPrintPage = lazy(() =>
  import("../pages/LabelPrintPage").then((m) => ({ default: m.LabelPrintPage })),
);
const CategoriesPage = lazy(() =>
  import("../pages/CategoriesPage").then((m) => ({ default: m.CategoriesPage })),
);
const WarehousesPage = lazy(() =>
  import("../pages/WarehousesPage").then((m) => ({ default: m.WarehousesPage })),
);
const UnitsPage = lazy(() =>
  import("../pages/UnitsPage").then((m) => ({ default: m.UnitsPage })),
);
const DepartmentsPage = lazy(() =>
  import("../pages/DepartmentsPage").then((m) => ({ default: m.DepartmentsPage })),
);
const SuppliersPage = lazy(() =>
  import("../pages/SuppliersPage").then((m) => ({ default: m.SuppliersPage })),
);
const UsersPage = lazy(() =>
  import("../pages/UsersPage").then((m) => ({ default: m.UsersPage })),
);
const RolesPage = lazy(() =>
  import("../pages/RolesPage").then((m) => ({ default: m.RolesPage })),
);
const ReportsPage = lazy(() =>
  import("../pages/ReportsPage").then((m) => ({ default: m.ReportsPage })),
);
const AuditLogPage = lazy(() =>
  import("../pages/AuditLogPage").then((m) => ({ default: m.AuditLogPage })),
);
const SettingsPage = lazy(() =>
  import("../pages/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);

export const router = createBrowserRouter([
  {
    element: (
      <Suspense fallback={<RouteLoading />}>
        <PublicLayout />
      </Suspense>
    ),
    children: [
      { path: "/", element: <LandingPage /> },
      { path: "/login", element: <LoginPage /> },
      { path: "/lupa-password", element: <ForgotPasswordPage /> },
      { path: "/reset-password", element: <ResetPasswordPage /> },
      { path: "/publik", element: <PublicDashboardPage /> },
      { path: "/publik/aset/:publicCode", element: <PublicAssetDetailPage /> },
      { path: "/403", element: <ForbiddenPage /> },
    ],
  },
  {
    element: (
      <RequireAuth>
        <Suspense fallback={<RouteLoading />}>
          <AppLayout />
        </Suspense>
      </RequireAuth>
    ),
    children: [
      { path: "/dashboard", element: <DashboardPage /> },
      {
        path: "/gudang-digital",
        element: (
          <RequirePermission code="inventory.view">
            <GudangDigitalPage />
          </RequirePermission>
        ),
      },
      {
        path: "/admin",
        element: (
          <RequireSuperAdmin>
            <SuperAdminDashboardPage />
          </RequireSuperAdmin>
        ),
      },
      {
        path: "/aset",
        element: (
          <RequirePermission code="assets.view">
            <AssetListPage />
          </RequirePermission>
        ),
      },
      {
        path: "/aset/tambah",
        element: (
          <RequirePermission code="assets.create">
            <AssetFormPage />
          </RequirePermission>
        ),
      },
      {
        path: "/aset/:id",
        element: (
          <RequirePermission code="assets.view">
            <AssetDetailPage />
          </RequirePermission>
        ),
      },
      {
        path: "/aset/:id/ubah",
        element: (
          <RequirePermission code="assets.update">
            <AssetFormPage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan",
        element: (
          <RequirePermission code="inventory.view">
            <InventoryListPage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/:id",
        element: (
          <RequirePermission code="inventory.view">
            <InventoryDetailPage />
          </RequirePermission>
        ),
      },
      {
        path: "/transaksi/masuk",
        element: (
          <RequirePermission code="inventory.receive">
            <ReceivePage />
          </RequirePermission>
        ),
      },
      {
        path: "/transaksi/keluar",
        element: (
          <RequirePermission code="inventory.issue">
            <IssuePage />
          </RequirePermission>
        ),
      },
      {
        path: "/transaksi/transfer",
        element: (
          <RequirePermission code="inventory.transfer">
            <TransferPage />
          </RequirePermission>
        ),
      },
      {
        path: "/transaksi/opname",
        element: (
          <RequirePermission code="inventory.adjust">
            <StockOpnamePage />
          </RequirePermission>
        ),
      },
      {
        path: "/permintaan",
        element: (
          <RequirePermission code="requests.view">
            <RequestListPage />
          </RequirePermission>
        ),
      },
      {
        path: "/permintaan/baru",
        element: (
          <RequirePermission code="requests.create">
            <RequestFormPage />
          </RequirePermission>
        ),
      },
      {
        path: "/permintaan/upload",
        element: (
          <RequirePermission code="requests.create">
            <RequestUploadPage />
          </RequirePermission>
        ),
      },
      {
        path: "/permintaan/sisa",
        element: (
          <RequirePermission code="requests.view">
            <PendingPartialPage />
          </RequirePermission>
        ),
      },
      {
        path: "/permintaan/:id",
        element: (
          <RequirePermission code="requests.view">
            <RequestDetailPage />
          </RequirePermission>
        ),
      },
      {
        path: "/pembelian",
        element: (
          <RequirePermission code="inventory.receive">
            <PurchaseOrderListPage />
          </RequirePermission>
        ),
      },
      {
        path: "/pembelian/baru",
        element: (
          <RequirePermission code="inventory.receive">
            <PurchaseOrderFormPage />
          </RequirePermission>
        ),
      },
      {
        path: "/pembelian/:id",
        element: (
          <RequirePermission code="inventory.receive">
            <PurchaseOrderDetailPage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/baru",
        element: (
          <RequirePermission code="inventory.view">
            <StokKondisiPage kondisi="baru" />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/return",
        element: (
          <RequirePermission code="inventory.view">
            <StokKondisiPage kondisi="return" />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/unready",
        element: (
          <RequirePermission code="inventory.view">
            <StokKondisiPage kondisi="unready" />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/peringatan-stok",
        element: (
          <RequirePermission code="inventory.view">
            <StockAlertsPage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/stok-kosong",
        element: (
          <RequirePermission code="inventory.view">
            <EmptyStockPage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/stok-minus",
        element: (
          <RequirePermission code="inventory.view">
            <NegativeStockPage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/dead-stock",
        element: (
          <RequirePermission code="inventory.view">
            <DeadStockPage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/lacak-barcode",
        element: (
          <RequirePermission code="inventory.view">
            <LacakBarcodePage />
          </RequirePermission>
        ),
      },
      {
        path: "/persediaan/daftar-barcode",
        element: (
          <RequirePermission code="inventory.view">
            <DaftarBarcodePage />
          </RequirePermission>
        ),
      },
      {
        path: "/transaksi/kartu-stok",
        element: (
          <RequirePermission code="inventory.receive">
            <KartuStokPage />
          </RequirePermission>
        ),
      },
      {
        path: "/transaksi/log",
        element: (
          <RequirePermission code="inventory.view">
            <TransactionLogPage />
          </RequirePermission>
        ),
      },
      {
        path: "/transaksi/riwayat",
        element: (
          <RequirePermission code="inventory.view">
            <TransactionHistoryPage />
          </RequirePermission>
        ),
      },
      { path: "/pindai", element: <ScannerPage /> },
      {
        path: "/label",
        element: (
          <RequirePermission code="labels.print">
            <LabelPrintPage />
          </RequirePermission>
        ),
      },
      {
        path: "/master/kategori",
        element: (
          <RequirePermission code="settings.manage">
            <CategoriesPage />
          </RequirePermission>
        ),
      },
      {
        path: "/master/gudang",
        element: (
          <RequirePermission code="settings.manage">
            <WarehousesPage />
          </RequirePermission>
        ),
      },
      {
        path: "/master/satuan",
        element: (
          <RequirePermission code="settings.manage">
            <UnitsPage />
          </RequirePermission>
        ),
      },
      {
        path: "/master/departemen",
        element: (
          <RequirePermission code="settings.manage">
            <DepartmentsPage />
          </RequirePermission>
        ),
      },
      {
        path: "/master/pemasok",
        element: (
          <RequirePermission code="settings.manage">
            <SuppliersPage />
          </RequirePermission>
        ),
      },
      {
        path: "/pengguna",
        element: (
          <RequirePermission code="users.manage">
            <UsersPage />
          </RequirePermission>
        ),
      },
      {
        path: "/peran",
        element: (
          <RequireSuperAdmin>
            <RolesPage />
          </RequireSuperAdmin>
        ),
      },
      {
        path: "/laporan/live-stok",
        element: (
          <RequirePermission code="reports.view">
            <LiveStockPage />
          </RequirePermission>
        ),
      },
      {
        path: "/laporan",
        element: (
          <RequirePermission code="reports.view">
            <ReportsPage />
          </RequirePermission>
        ),
      },
      {
        path: "/audit",
        element: (
          <RequirePermission code="audit.view">
            <AuditLogPage />
          </RequirePermission>
        ),
      },
      {
        path: "/pengaturan",
        element: (
          <RequirePermission code="settings.manage">
            <SettingsPage />
          </RequirePermission>
        ),
      },
      {
        path: "/pengaturan/akun",
        element: (
          <RequirePermission code="users.manage">
            <UserManagementPage />
          </RequirePermission>
        ),
      },
      { path: "/403", element: <ForbiddenPage /> },
    ],
  },
  { path: "*", element: <NotFoundPage /> },
  { path: "/index.html", element: <Navigate to="/" replace /> },
]);
