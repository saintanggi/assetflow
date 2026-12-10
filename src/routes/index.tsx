import { createBrowserRouter, Navigate } from "react-router-dom";
import { AppLayout } from "../layouts/AppLayout";
import { PublicLayout } from "../layouts/PublicLayout";
import { RequireAuth, RequirePermission, RequireSuperAdmin } from "./guards";

import { LandingPage } from "../pages/LandingPage";
import { LoginPage } from "../pages/LoginPage";
import { ForgotPasswordPage } from "../pages/ForgotPasswordPage";
import { ResetPasswordPage } from "../pages/ResetPasswordPage";
import { PublicDashboardPage } from "../pages/PublicDashboardPage";
import { PublicAssetDetailPage } from "../pages/PublicAssetDetailPage";
import { DashboardPage } from "../pages/DashboardPage";
import { GudangDigitalPage } from "../pages/GudangDigitalPage";
import { SuperAdminDashboardPage } from "../pages/SuperAdminDashboardPage";
import { AssetListPage } from "../pages/AssetListPage";
import { AssetDetailPage } from "../pages/AssetDetailPage";
import { AssetFormPage } from "../pages/AssetFormPage";
import { InventoryListPage } from "../pages/InventoryListPage";
import { InventoryDetailPage } from "../pages/InventoryDetailPage";
import { ReceivePage } from "../pages/ReceivePage";
import { IssuePage } from "../pages/IssuePage";
import { TransferPage } from "../pages/TransferPage";
import { StockOpnamePage } from "../pages/StockOpnamePage";
import { TransactionHistoryPage } from "../pages/TransactionHistoryPage";
import { TransactionLogPage } from "../pages/TransactionLogPage";
import { LacakBarcodePage } from "../pages/LacakBarcodePage";
import { DaftarBarcodePage } from "../pages/DaftarBarcodePage";
import { StokKondisiPage } from "../pages/StokKondisiPage";
import { KartuStokPage } from "../pages/KartuStokPage";
import { LiveStockPage } from "../pages/LiveStockPage";
import { StockAlertsPage } from "../pages/StockAlertsPage";
import { EmptyStockPage } from "../pages/EmptyStockPage";
import { DeadStockPage } from "../pages/DeadStockPage";
import { RequestListPage } from "../pages/RequestListPage";
import { UserManagementPage } from "../pages/UserManagementPage";
import { RequestFormPage } from "../pages/RequestFormPage";
import { RequestDetailPage } from "../pages/RequestDetailPage";
import { PurchaseOrderListPage } from "../pages/PurchaseOrderListPage";
import { PurchaseOrderFormPage } from "../pages/PurchaseOrderFormPage";
import { PurchaseOrderDetailPage } from "../pages/PurchaseOrderDetailPage";
import { PendingPartialPage } from "../pages/PendingPartialPage";
import { RequestUploadPage } from "../pages/RequestUploadPage";
import { ScannerPage } from "../pages/ScannerPage";
import { LabelPrintPage } from "../pages/LabelPrintPage";
import { CategoriesPage } from "../pages/CategoriesPage";
import { WarehousesPage } from "../pages/WarehousesPage";
import { UnitsPage } from "../pages/UnitsPage";
import { DepartmentsPage } from "../pages/DepartmentsPage";
import { SuppliersPage } from "../pages/SuppliersPage";
import { UsersPage } from "../pages/UsersPage";
import { RolesPage } from "../pages/RolesPage";
import { ReportsPage } from "../pages/ReportsPage";
import { AuditLogPage } from "../pages/AuditLogPage";
import { SettingsPage } from "../pages/SettingsPage";
import { ForbiddenPage } from "../pages/ForbiddenPage";
import { NotFoundPage } from "../pages/NotFoundPage";

export const router = createBrowserRouter([
  {
    element: <PublicLayout />,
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
        <AppLayout />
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
