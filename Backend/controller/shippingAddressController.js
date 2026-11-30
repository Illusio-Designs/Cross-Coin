const { ShippingAddress } = require("../model/shippingAddressModel.js");
const { GuestUser } = require("../model/guestUserModel.js");
const { Op } = require("sequelize");
const { sequelize } = require("../config/db.js");
const { logger } = require('../config/logging.js');

async function preserveOrderAddress(address, transaction) {
  const { Order } = require('../model/orderModel.js');
  const where = { shipping_address_id: address.id };
  if (!await Order.count({ where, transaction })) return;
  const snapshot = await ShippingAddress.create({
    full_name: address.full_name, address: address.address, landmark: address.landmark,
    city: address.city, state: address.state, pincode: address.pincode,
    country: address.country, phone: address.phone,
  }, { transaction });
  await Order.update({ shipping_address_id: snapshot.id }, { where, transaction, silent: true });
}

// Create a new shipping address
module.exports.createShippingAddress = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const {
      full_name,
      address,
      landmark,
      city,
      state,
      postal_code,
      country,
      phone_number,
      is_default,
    } = req.body;
    const userId = req.user.id;

    // Validate required fields (landmark is optional but improves quality score)
    if (
      !address ||
      !city ||
      !state ||
      !postal_code ||
      !country ||
      !phone_number
    ) {
      await transaction.rollback();
      return res.status(400).json({ message: "All fields are required" });
    }

    // ── Comprehensive address validation ──────────────────────────────────
    const { validateShippingAddress } = require('../services/shippingValidationService');
    const addrValidation = validateShippingAddress({
      full_name: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.username,
      address,
      city,
      state,
      pincode: postal_code,
      phone: phone_number,
    });

    if (!addrValidation.valid) {
      await transaction.rollback();
      return res.status(400).json({
        // Name the exact problems so the customer knows what to fix.
        message: addrValidation.errors.join('. '),
        errors: addrValidation.errors,
        warnings: addrValidation.warnings,
      });
    }

    // If setting as default, unset any existing default address
    if (is_default) {
      await ShippingAddress.update(
        { is_default: false },
        {
          where: {
            user_id: userId,
            is_default: true,
          },
          transaction,
        }
      );
    }

    // Check if this is the first address for the user
    const addressCount = await ShippingAddress.count({
      where: { user_id: userId },
      transaction,
    });

    // If it's the first address, set it as default regardless of input
    const makeDefault = addressCount === 0 ? true : is_default || false;

    // Create the shipping address
    // Pass raw phone_number — the Sequelize setter encrypts automatically
    const shippingAddress = await ShippingAddress.create(
      {
        user_id: userId,
        full_name: full_name || `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.username || "",
        address,
        landmark: landmark || null,
        city,
        state,
        pincode: postal_code,
        country,
        phone: phone_number,
        is_default: makeDefault,
      },
      { transaction }
    );

    await transaction.commit();

    // Transform response to match frontend expectations
    // Access shippingAddress.phone which triggers the Sequelize getter (decrypts)
    const responseAddress = {
      id: shippingAddress.id,
      user_id: shippingAddress.user_id,
      full_name: shippingAddress.full_name,
      address: shippingAddress.address,
      landmark: shippingAddress.landmark,
      city: shippingAddress.city,
      state: shippingAddress.state,
      postal_code: shippingAddress.pincode,
      pincode: shippingAddress.pincode,
      country: shippingAddress.country,
      phone_number: shippingAddress.phone,
      phone: shippingAddress.phone,
      is_default: shippingAddress.is_default,
      address_hash: shippingAddress.address_hash,
      createdAt: shippingAddress.createdAt,
      updatedAt: shippingAddress.updatedAt
    };

    res.status(201).json({
      message: "Shipping address created successfully",
      shippingAddress: responseAddress,
    });
  } catch (error) {
    await transaction.rollback();
    logger.error("Error creating shipping address:", error);
    res.status(500).json({
      message: "Failed to create shipping address",
      error: error.message,
    });
  }
};

// Get all shipping addresses for a user
module.exports.getUserShippingAddresses = async (req, res) => {
  try {
    const userId = req.user.id;

    // Also find guest_user_ids linked to this user's orders
    const { Order } = require('../model/orderModel.js');
    const linkedGuestIds = await Order.findAll({
      where: { user_id: userId, guest_user_id: { [Op.ne]: null } },
      attributes: ['guest_user_id'],
      raw: true,
    }).then(rows => [...new Set(rows.map(r => r.guest_user_id).filter(Boolean))]);

    const whereClause = linkedGuestIds.length > 0
      ? { [Op.or]: [{ user_id: userId }, { guest_user_id: linkedGuestIds }] }
      : { user_id: userId };

    const shippingAddresses = await ShippingAddress.findAll({
      where: whereClause,
      order: [
        ["is_default", "DESC"],
        ["createdAt", "DESC"],
      ],
    });

    // Transform addresses to match frontend expectations
    const transformedAddresses = shippingAddresses.map(addr => ({
      id: addr.id,
      user_id: addr.user_id,
      full_name: addr.full_name,
      address: addr.address,
      landmark: addr.landmark,
      city: addr.city,
      state: addr.state,
      postal_code: addr.pincode,
      pincode: addr.pincode,
      country: addr.country,
      phone_number: addr.phone,
      phone: addr.phone,
      is_default: addr.is_default,
      address_hash: addr.address_hash,
      createdAt: addr.createdAt,
      updatedAt: addr.updatedAt
    }));

    res.json({ shippingAddresses: transformedAddresses });
  } catch (error) {
    logger.error("Error getting shipping addresses:", error);
    res.status(500).json({
      message: "Failed to get shipping addresses",
      error: error.message,
    });
  }
};

// Get a shipping address by ID
module.exports.getShippingAddressById = async (req, res) => {
  try {
    const addressId = req.params.id;
    const userId = req.user.id;

    const shippingAddress = await ShippingAddress.findOne({
      where: {
        id: addressId,
        user_id: userId,
      },
    });

    if (!shippingAddress) {
      return res.status(404).json({ message: "Shipping address not found" });
    }

    res.json({ shippingAddress });
  } catch (error) {
    logger.error("Error getting shipping address:", error);
    res.status(500).json({
      message: "Failed to get shipping address",
      error: error.message,
    });
  }
};

// Update a shipping address
module.exports.updateShippingAddress = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const addressId = req.params.id;
    const userId = req.user.id;
    const {
      full_name,
      address,
      landmark,
      city,
      state,
      postal_code,
      country,
      phone_number,
      is_default,
    } = req.body;

    // Find the address to update
    const shippingAddress = await ShippingAddress.findOne({
      where: {
        id: addressId,
        user_id: userId,
      },
      transaction,
      lock: true,
    });

    if (!shippingAddress) {
      await transaction.rollback();
      return res.status(404).json({ message: "Shipping address not found" });
    }

    // ── Validate the final address values ─────────────────────────────────
    const { validateShippingAddress } = require('../services/shippingValidationService');
    const addrValidation = validateShippingAddress({
      full_name: full_name || shippingAddress.full_name,
      address: address || shippingAddress.address,
      city: city || shippingAddress.city,
      state: state || shippingAddress.state,
      pincode: postal_code || shippingAddress.pincode,
      phone: phone_number || shippingAddress.phone,
    });

    if (!addrValidation.valid) {
      await transaction.rollback();
      return res.status(400).json({
        message: 'Address has issues that will cause delivery failure',
        errors: addrValidation.errors,
        warnings: addrValidation.warnings,
      });
    }

    // If setting as default, unset any existing default address
    if (is_default) {
      await ShippingAddress.update(
        { is_default: false },
        {
          where: {
            user_id: userId,
            is_default: true,
            id: { [Op.ne]: addressId }, // Don't update the current one
          },
          transaction,
        }
      );
    }

    // Update the address
    const updatePayload = {
      full_name: full_name || shippingAddress.full_name,
      address: address || shippingAddress.address,
      landmark: landmark !== undefined ? landmark : shippingAddress.landmark,
      city: city || shippingAddress.city,
      state: state || shippingAddress.state,
      pincode: postal_code || shippingAddress.pincode,
      country: country || shippingAddress.country,
      is_default:
        is_default !== undefined ? is_default : shippingAddress.is_default,
    };

    // Only update phone when explicitly provided; use instance setter
    // to ensure the Sequelize setter encrypts the value properly.
    if (phone_number !== undefined || Object.keys(updatePayload).some((key) =>
      key !== 'is_default' && updatePayload[key] !== shippingAddress[key])) {
      await preserveOrderAddress(shippingAddress, transaction);
    }
    if (phone_number !== undefined) {
      shippingAddress.phone = phone_number; // Triggers Sequelize setter (encrypts)
    }

    await shippingAddress.update(updatePayload, { transaction });

    await transaction.commit();

    // Fetch the updated address
    const updatedAddress = await ShippingAddress.findByPk(addressId);

    // Same shape as the create response (postal_code / phone_number aliases),
    // so storefronts can use the reply directly as the selected address.
    const responseAddress = {
      id: updatedAddress.id,
      user_id: updatedAddress.user_id,
      full_name: updatedAddress.full_name,
      address: updatedAddress.address,
      landmark: updatedAddress.landmark,
      city: updatedAddress.city,
      state: updatedAddress.state,
      postal_code: updatedAddress.pincode,
      pincode: updatedAddress.pincode,
      country: updatedAddress.country,
      phone_number: updatedAddress.phone,
      phone: updatedAddress.phone,
      is_default: updatedAddress.is_default,
      address_hash: updatedAddress.address_hash,
      createdAt: updatedAddress.createdAt,
      updatedAt: updatedAddress.updatedAt,
    };

    res.json({
      message: "Shipping address updated successfully",
      shippingAddress: responseAddress,
    });
  } catch (error) {
    await transaction.rollback();
    logger.error("Error updating shipping address:", error);
    res.status(500).json({
      message: "Failed to update shipping address",
      error: error.message,
    });
  }
};

// Delete a shipping address
module.exports.deleteShippingAddress = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const addressId = req.params.id;
    const userId = req.user.id;

    // Find the address to delete
    const shippingAddress = await ShippingAddress.findOne({
      where: {
        id: addressId,
        user_id: userId,
      },
      transaction,
      lock: true,
    });

    if (!shippingAddress) {
      await transaction.rollback();
      return res.status(404).json({ message: "Shipping address not found" });
    }

    // Check if this was the default address
    const wasDefault = shippingAddress.is_default;

    // Delete the address
    await preserveOrderAddress(shippingAddress, transaction);
    await shippingAddress.destroy({ transaction });

    // If the deleted address was the default, set a new default
    if (wasDefault) {
      const anotherAddress = await ShippingAddress.findOne({
        where: { user_id: userId },
        order: [["createdAt", "DESC"]],
        transaction,
      });

      if (anotherAddress) {
        anotherAddress.is_default = true;
        await anotherAddress.save({ transaction });
      }
    }

    await transaction.commit();

    res.json({ message: "Shipping address deleted successfully" });
  } catch (error) {
    await transaction.rollback();
    logger.error("Error deleting shipping address:", error);
    res.status(500).json({
      message: "Failed to delete shipping address",
      error: error.message,
    });
  }
};

// Set a shipping address as default
module.exports.setDefaultShippingAddress = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const addressId = req.params.id;
    const userId = req.user.id;

    // Verify the address exists and belongs to user
    const shippingAddress = await ShippingAddress.findOne({
      where: {
        id: addressId,
        user_id: userId,
      },
      transaction,
    });

    if (!shippingAddress) {
      await transaction.rollback();
      return res.status(404).json({ message: "Shipping address not found" });
    }

    // Unset any existing default address
    await ShippingAddress.update(
      { is_default: false },
      {
        where: {
          user_id: userId,
          is_default: true,
        },
        transaction,
      }
    );

    // Set this address as default
    shippingAddress.is_default = true;
    await shippingAddress.save({ transaction });

    await transaction.commit();

    res.json({
      message: "Default shipping address updated successfully",
      shippingAddress,
    });
  } catch (error) {
    await transaction.rollback();
    logger.error("Error setting default shipping address:", error);
    res.status(500).json({
      message: "Failed to set default shipping address",
      error: error.message,
    });
  }
};

// Guest-specific shipping address — now creates/finds a consumer user instead of GuestUser
module.exports.createGuestShippingAddress = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { address, landmark, city, state, postal_code, country, phone_number, guest_info } = req.body;
    const { email, firstName, lastName } = guest_info || {};

    if (!address || !city || !state || !postal_code || !phone_number || !email || !firstName) {
      await transaction.rollback();
      return res.status(400).json({ message: "All fields are required" });
    }

    // ── Comprehensive address validation ──────────────────────────────────
    const { validateShippingAddress } = require('../services/shippingValidationService');
    const addrValidation = validateShippingAddress({
      full_name: `${firstName} ${lastName || ''}`.trim(),
      address,
      city,
      state,
      pincode: postal_code,
      phone: phone_number,
    });

    if (!addrValidation.valid) {
      await transaction.rollback();
      return res.status(400).json({
        message: 'Address has issues that will cause delivery failure',
        errors: addrValidation.errors,
        warnings: addrValidation.warnings,
      });
    }

    const digits = String(phone_number).replace(/\D/g, '').slice(-10);
    const guest = await GuestUser.create({
      firstName, lastName: lastName || '', email: email.toLowerCase(), phone: digits,
    }, { transaction });

    const shippingAddress = await ShippingAddress.create({
      guest_user_id: guest.id,
      full_name: `${firstName} ${lastName || ''}`.trim(),
      address,
      landmark: landmark || null,
      city, state,
      pincode: postal_code,
      country: country || 'India',
      phone: phone_number,
      is_default: false,
    }, { transaction });

    await transaction.commit();
    res.status(201).json({ message: "Shipping address created successfully", shippingAddress });
  } catch (error) {
    await transaction.rollback();
    res.status(500).json({ message: "Failed to create shipping address", error: error.message });
  }
};

module.exports.getGuestShippingAddresses = async (req, res) => {
  try {
    const { guest_email } = req.query;
    if (!guest_email) return res.json({ shippingAddresses: [] });

    // Require authentication — prevent unauthenticated data leaks
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { User } = require('../model/userModel.js');
    const user = await User.findOne({ where: { email: guest_email.toLowerCase() } });
    if (!user) return res.json({ shippingAddresses: [] });

    // Verify the authenticated user matches the email lookup
    if (user.id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied' });
    }

    const shippingAddresses = await ShippingAddress.findAll({
      where: { user_id: user.id },
      order: [["createdAt", "DESC"]],
    });
    res.json({ shippingAddresses });
  } catch (error) {
    res.status(500).json({ message: "Failed to get shipping addresses", error: error.message });
  }
};

